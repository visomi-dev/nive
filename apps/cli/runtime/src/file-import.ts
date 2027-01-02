import { previewImportDocument, readImportDocument } from '@nive/backend-assistant-import';
import {
  accountInput,
  csvDelimiter,
  fileColumnMapping,
  importFileFormat,
  maxImportFileRows,
  maxStatementFileRows,
} from '@nive/finance';
import { z } from 'zod';

import type { RuntimeImportBatch } from './import-plan';
import { readLocalFile, type LocalImportFile } from './local-import-file';
import { reviewStatementParts, type StatementPart } from './statement-import-parts';
import type { CallPersonalVault } from './vault-socket';

export const importFilePath = z.string().min(1).max(4096);
export const previewFileInput = z.strictObject({ path: importFilePath, delimiter: csvDelimiter.optional() });
export const importFileInput = z.strictObject({
  requestId: z.uuid(),
  account: z.union([
    z.strictObject({ id: z.uuid() }),
    accountInput.pick({ name: true, currency: true, openingMinor: true }),
  ]),
  files: z
    .array(
      z.strictObject({
        path: importFilePath,
        sheet: z.string().min(1).max(31).optional(),
        delimiter: csvDelimiter.optional(),
        mapping: fileColumnMapping.optional(),
      }),
    )
    .min(1)
    .max(50),
  exportPlan: z.boolean().optional(),
});
type FileImportInput = z.infer<typeof importFileInput>;
export type FileImportReview = {
  clippedInvoiceRows?: ReadonlySet<number>;
  expectedOwnerRfc?: string | null;
  statementPart?: StatementPart;
};
export type FileImportBatch = RuntimeImportBatch & { exportPlan?: boolean };
type FileSources = {
  getSources: () => Promise<LocalImportFile[]>;
  directory: string;
  signal: AbortSignal;
  apply: CallPersonalVault;
};

export async function previewLocalImportFile(
  format: ReturnType<typeof importFileFormat>,
  source: LocalImportFile,
  signal: AbortSignal,
  delimiter?: z.infer<typeof csvDelimiter>,
) {
  const bytes = await readLocalFile(source, signal);

  return previewImportDocument(format, bytes, delimiter);
}

export async function importFiles<Result extends { status: string } | { error: string }>(
  { files, account, requestId, exportPlan }: FileImportInput,
  { getSources, directory, signal, apply }: FileSources,
  review: (batch: FileImportBatch, details: FileImportReview, invoke: CallPersonalVault) => Promise<Result>,
) {
  const formats = files.map(({ path }) => importFileFormat(path));
  const rows: RuntimeImportBatch['groups'][number]['rows'] = [];
  const clippedInvoiceRows = new Set<number>();
  let skipped = 0;
  const sources = await getSources();
  const includesCfdi = formats.includes('cfdi');
  const rowLimit = includesCfdi ? maxImportFileRows : maxStatementFileRows;
  const rfc = await (includesCfdi ? readOwnerRfc(directory, signal, apply) : null);

  for (const [index, { delimiter, sheet, mapping }] of files.entries()) {
    signal.throwIfAborted();
    const bytes = await readLocalFile(sources[index], signal);
    const parsed = await readImportDocument(formats[index], bytes, { delimiter, sheet, mapping, ownerRfc: rfc });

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
    return { status: 'skipped', skipped } as const;
  }

  const batch = { requestId, exportPlan, groups: [{ account, rows, budgets: [] }] };

  if (rows.length > maxImportFileRows) {
    return reviewStatementParts(batch, signal, apply, (part, statementPart, invoke) =>
      review(part, { statementPart }, invoke),
    );
  }

  const result = await review(batch, { clippedInvoiceRows, ...(includesCfdi && { expectedOwnerRfc: rfc }) }, apply);

  return { ...result, ...(skipped && { skipped }) };
}

export async function readOwnerRfc(directory: string, signal: AbortSignal, apply: CallPersonalVault) {
  const profile = await apply(directory, { kind: 'finance-read', read: { query: 'import-profile' } }, signal);

  if (profile.status !== 'import_profile' || !('ownerRfc' in profile)) {
    throw new Error('unavailable');
  }

  return profile.ownerRfc;
}
