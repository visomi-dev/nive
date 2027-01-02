import { personalImportSkill } from '@nive/backend-assistant-import';
import { importFileFormat, ownerRfc, reviewLine } from '@nive/finance';
import { z } from 'zod';

import { reviewMcpChanges, reviewMcpImport, type McpRequest } from './bootstrap-mcp';
import { importFileInput, importFiles, previewFileInput, previewLocalImportFile } from './file-import';
import { financeFailure, financeInput } from './finance-errors';
import { inspectLocalImportFile, type LocalImportFile } from './local-import-file';
import { callVault, type CallPersonalVault } from './vault-socket';

const profileInput = z.strictObject({
  requestId: z.uuid(),
  rfc: ownerRfc.nullable(),
  exportPlan: z.boolean().optional(),
});

export const fileImportToolDefinitions = [
  {
    name: 'nive_preview_file',
    description: personalImportSkill.mcp.preview,
    inputSchema: z.toJSONSchema(previewFileInput),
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

async function approveFile(
  path: string,
  message: string,
  client: ApprovalClient,
  request: McpRequest,
): Promise<LocalImportFile> {
  request.signal.throwIfAborted();

  if (!client.getClientCapabilities()?.elicitation?.form) {
    throw new Error('file_approval_unavailable');
  }

  const approved = await inspectLocalImportFile(path);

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

export async function previewMcpFile(input: unknown, client: ApprovalClient, request: McpRequest) {
  try {
    const { path, delimiter } = financeInput(previewFileInput, input);
    const format = importFileFormat(path);
    const message =
      format === 'cfdi'
        ? 'Share the row count from this XML file with your AI assistant?'
        : 'Share this file’s headers and up to five sample rows per sheet with your AI assistant?';
    const source = await approveFile(path, message, client, request);
    const preview = await previewLocalImportFile(format, source, request.signal, delimiter);

    return preview;
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

async function approveFiles(files: { path: string }[], client: ApprovalClient, request: McpRequest) {
  const approved = new Map<string, LocalImportFile>();
  const sources: LocalImportFile[] = [];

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
    const parsed = financeInput(importFileInput, input);

    const result = await importFiles(
      parsed,
      { getSources: () => approveFiles(parsed.files, client, request), directory, signal: request.signal, apply },
      (batch, details, invoke) => reviewMcpImport(batch, client, directory, { ...request, ...details }, invoke),
    );

    return result;
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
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
