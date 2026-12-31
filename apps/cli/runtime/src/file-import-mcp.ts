import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

import { personalImportSkill, previewImportDocument, readImportDocument } from '@nive/backend-assistant-import';
import {
  accountInput,
  csvDelimiter,
  fileColumnMapping,
  importFileFormat,
  maxImportFileBytes,
  maxImportFileRows,
  maxStatementFileRows,
  ownerRfc,
  reviewLine,
} from '@nive/finance';
import { z } from 'zod';

import { reviewMcpChanges, reviewMcpImport, type McpRequest } from './bootstrap-mcp';
import { financeFailure, financeInput } from './finance-errors';
import type { RuntimeImportBatch } from './import-plan';
import { reviewStatementParts } from './statement-import-parts';
import { callVault, type CallPersonalVault } from './vault-socket';

const filePath = z.string().min(1).max(4096);
const previewInput = z.strictObject({ path: filePath, delimiter: csvDelimiter.optional() });
const importFileInput = z.strictObject({
  requestId: z.uuid(),
  account: z.union([
    z.strictObject({ id: z.uuid() }),
    accountInput.pick({ name: true, currency: true, openingMinor: true }),
  ]),
  files: z
    .array(
      z.strictObject({
        path: filePath,
        sheet: z.string().min(1).max(31).optional(),
        delimiter: csvDelimiter.optional(),
        mapping: fileColumnMapping.optional(),
      }),
    )
    .min(1)
    .max(50),
  exportPlan: z.boolean().optional(),
});
const profileInput = z.strictObject({
  requestId: z.uuid(),
  rfc: ownerRfc.nullable(),
  exportPlan: z.boolean().optional(),
});

export const fileImportToolDefinitions = [
  {
    name: 'nive_preview_file',
    description: personalImportSkill.mcp.preview,
    inputSchema: z.toJSONSchema(previewInput),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'nive_import_file',
    description: personalImportSkill.mcp.importFile,
    inputSchema: z.toJSONSchema(importFileInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'nive_set_owner_rfc',
    description: personalImportSkill.mcp.setOwnerRfc,
    inputSchema: z.toJSONSchema(profileInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

type ApprovalClient = Parameters<typeof reviewMcpImport>[1];
type ApprovedFile = { path: string; before: BigIntStats };

async function approveFile(
  path: string,
  message: string,
  client: ApprovalClient,
  request: McpRequest,
): Promise<ApprovedFile> {
  request.signal.throwIfAborted();

  if (!client.getClientCapabilities()?.elicitation?.form) {
    throw new Error('file_approval_unavailable');
  }

  if (!isAbsolute(path) || path.includes('\0') || (process.platform === 'win32' && /^(?:\\\\|\/\/)/.test(path))) {
    throw new Error('file_path_invalid');
  }

  const approved = await realpath(path)
    .then(async (resolved) => {
      const before = await lstat(resolved, { bigint: true });

      return { path: resolved, before };
    })
    .catch(() => {
      throw new Error('file_read_invalid');
    });

  if (!approved.before.isFile() || approved.before.size > maxImportFileBytes) {
    throw new Error('file_read_invalid');
  }

  request.signal.throwIfAborted();

  request.markImportedText?.();

  const answer = await client
    .elicitInput(
      {
        mode: 'form',
        message: `${message}\n${reviewLine(approved.path)}`,
        requestedSchema: { type: 'object', properties: {} },
      },
      { relatedRequestId: request.requestId, signal: request.signal, timeout: 5 * 60_000 },
    )
    .catch(() => {
      throw new Error('file_approval_unavailable');
    });

  request.signal.throwIfAborted();

  if (answer.action !== 'accept') {
    throw new Error('file_approval_denied');
  }

  return approved;
}

async function readLocalFile({ path, before }: ApprovedFile, signal: AbortSignal): Promise<ArrayBuffer> {
  try {
    signal.throwIfAborted();

    const resolved = await realpath(path);

    if (resolved !== path) {
      throw new Error('file_read_invalid');
    }

    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));

    try {
      const opened = await handle.stat({ bigint: true });

      checkOpenedFile(before, opened);

      const bytes = await readBounded(handle, Number(opened.size), signal);
      const after = await handle.stat({ bigint: true });

      if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
        throw new Error('file_read_invalid');
      }

      return bytes;
    } finally {
      await handle.close();
    }
  } catch {
    signal.throwIfAborted();

    throw new Error('file_read_invalid');
  }
}

function checkOpenedFile(before: BigIntStats, opened: BigIntStats) {
  if (
    !opened.isFile() ||
    opened.ino !== before.ino ||
    opened.dev !== before.dev ||
    opened.size !== before.size ||
    opened.ctimeNs !== before.ctimeNs ||
    opened.mtimeNs !== before.mtimeNs
  ) {
    throw new Error('file_read_invalid');
  }
}

async function readBounded(handle: FileHandle, size: number, signal: AbortSignal) {
  const bytes = new ArrayBuffer(size);
  const view = new Uint8Array(bytes);
  let offset = 0;

  while (offset < view.length) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(view, offset, view.length - offset, offset);

    if (!bytesRead) {
      throw new Error('file_read_invalid');
    }

    offset += bytesRead;
  }

  return bytes;
}

export async function previewMcpFile(input: unknown, client: ApprovalClient, request: McpRequest) {
  try {
    const { path, delimiter } = financeInput(previewInput, input);
    const format = importFileFormat(path);
    const message =
      format === 'cfdi'
        ? 'Share the row count from this XML file with your AI assistant?'
        : 'Share this file’s headers and up to five sample rows per sheet with your AI assistant?';
    const source = await approveFile(path, message, client, request);
    const bytes = await readLocalFile(source, request.signal);

    const preview = await previewImportDocument(format, bytes, delimiter);

    return preview;
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

async function approveFiles(files: { path: string }[], client: ApprovalClient, request: McpRequest) {
  const approved = new Map<string, ApprovedFile>();
  const sources: ApprovedFile[] = [];

  for (const { path } of files) {
    const cached = approved.get(path);

    if (cached) {
      sources.push(cached);
    } else {
      const source = await approveFile(
        path,
        'Allow Nive to read this file for import? You’ll review the rows before saving them.',
        client,
        request,
      );

      approved.set(path, source);
      sources.push(source);
    }
  }

  return sources;
}

export async function importMcpFiles(
  input: unknown,
  client: Parameters<typeof reviewMcpImport>[1],
  directory: string,
  request: McpRequest,
  apply: CallPersonalVault = callVault,
) {
  try {
    const { files, account, requestId, exportPlan } = financeInput(importFileInput, input);
    const formats = files.map(({ path }) => importFileFormat(path));
    const rows: RuntimeImportBatch['groups'][number]['rows'] = [];
    const clippedInvoiceRows = new Set<number>();
    let skipped = 0;
    const approvedFiles = await approveFiles(files, client, request);
    const includesCfdi = formats.includes('cfdi');
    const rowLimit = includesCfdi ? maxImportFileRows : maxStatementFileRows;
    const rfc = await readOwnerRfc(includesCfdi, directory, request.signal, apply);

    for (const [index, { delimiter, sheet, mapping }] of files.entries()) {
      request.signal.throwIfAborted();
      const format = formats[index];
      const bytes = await readLocalFile(approvedFiles[index], request.signal);
      const parsed = await readImportDocument(format, bytes, { delimiter, sheet, mapping, ownerRfc: rfc });

      if (parsed.clippedDescription) {
        clippedInvoiceRows.add(rows.length + 1);
      }

      skipped += parsed.skipped;
      rows.push(...parsed.rows);

      if (rows.length > rowLimit) {
        throw new Error(includesCfdi ? 'file_rows_limit' : 'statement_rows_limit');
      }
    }

    if (!rows.length) {
      return { status: 'skipped', skipped };
    }

    if (rows.length > maxImportFileRows) {
      const result = await reviewStatementParts(
        { requestId, exportPlan, groups: [{ account, rows, budgets: [] }] },
        client,
        directory,
        request,
        apply,
      );

      return result;
    }

    const result = await reviewMcpImport(
      { requestId, exportPlan, groups: [{ account, rows, budgets: [] }] },
      client,
      directory,
      { ...request, clippedInvoiceRows, ...(includesCfdi && { expectedOwnerRfc: rfc }) },
      apply,
    );

    return { ...result, ...(skipped && { skipped }) };
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

async function readOwnerRfc(includesCfdi: boolean, directory: string, signal: AbortSignal, apply: CallPersonalVault) {
  if (!includesCfdi) {
    return null;
  }

  const profile = await apply(directory, { kind: 'finance-read', read: { query: 'import-profile' } }, signal);

  if (profile.status !== 'import_profile' || !('ownerRfc' in profile)) {
    throw new Error('unavailable');
  }

  return profile.ownerRfc;
}

export async function setMcpOwnerRfc(
  input: unknown,
  client: Parameters<typeof reviewMcpChanges>[1],
  directory: string,
  request: McpRequest,
  apply: CallPersonalVault,
) {
  try {
    const { requestId, rfc, exportPlan } = financeInput(profileInput, input);

    return reviewMcpChanges(
      { plan: { requestId, operations: [{ kind: 'set_owner_rfc', rfc }] }, exportPlan },
      client,
      directory,
      request,
      apply,
    );
  } catch (error) {
    return financeFailure(error);
  }
}
