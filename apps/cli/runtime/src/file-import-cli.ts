import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { importFileFormat, reviewLine, safeTerminalText } from '@nive/finance';

import { writeExportedPlan } from './exported-plan';
import {
  importFileInput,
  importFilePath,
  importFiles,
  previewFileInput,
  previewLocalImportFile,
  type FileImportBatch,
  type FileImportReview,
} from './file-import';
import { financeInput, InvalidFinanceInput } from './finance-errors';
import { importBatchInput, importReview, serializeRuntimeImportPlan } from './import-plan';
import { importReviewCopy } from './import-review-copy';
import {
  importTerminalFailure,
  runImportTerminalCommand,
  type ImportTerminalContext,
  type ImportTerminalIO,
} from './import-terminal-command';
import { inspectLocalImportFile, readLocalFile } from './local-import-file';
import { hasOnlyRecordedFileRows } from './statement-import-parts';
import { requireTerminal, reviewInTerminal } from './terminal';
import { approveReviewedPlan, ReportedBatchNotice } from './vault-socket';

const previewUsage = 'nive import preview <file> [--delimiter <separator>] [--json]';
const fileUsage =
  'nive import --file <path> [--file <path>] (--account <id> | --new-account <name> --currency <code> [--opening-minor <amount>]) [--mapping <file.json>] [--sheet <name>] [--delimiter <separator>] [--json] [--plan-out <file>] [--request-id <UUID>]';

export const fileImportUsage = `${previewUsage}\n${fileUsage}`;

export function isFileImportCommand(args: string[]) {
  return args[0] === 'preview' || args.some((arg) => arg === '--file' || arg.startsWith('--file='));
}

export function runFileImportCommand(args: string[], directory: string, signal: AbortSignal, io?: ImportTerminalIO) {
  return runImportTerminalCommand(
    args.includes('--json'),
    directory,
    signal,
    async (context) => {
      if (args[0] === 'preview') {
        return previewFile(args.slice(1), signal);
      }

      const result = await prepareFileImport(args, context);

      return formatFileResult(result);
    },
    io,
  );
}

async function previewFile(args: string[], signal: AbortSignal) {
  const { values, positionals } = parseFileOptions(() =>
    parseArgs({
      args,
      allowPositionals: true,
      options: { delimiter: { type: 'string' }, json: { type: 'boolean' } },
    }),
  );

  if (positionals.length !== 1) {
    throw new InvalidFinanceInput('file');
  }

  const { path, delimiter: separator } = financeInput(previewFileInput, {
    path: positionals[0],
    delimiter: values.delimiter,
  });
  const format = importFileFormat(path);
  const source = await inspectLocalImportFile(resolve(path));
  const result = await previewLocalImportFile(format, source, signal, separator);
  const label = result.format === 'cfdi' ? 'CFDI XML' : result.format.toUpperCase();

  if ('rowCount' in result) {
    return { result, text: `${label} · Rows ${result.rowCount} · Skipped ${result.skipped}` };
  }

  const lines = result.tables.flatMap(({ headers, rows, delimiter, sheet, sourceSheet }) => [
    ...(sheet === undefined ? [] : [`Sheet ${reviewLine(sheet)}`]),
    ...(sourceSheet === undefined ? [] : [`Original sheet name ${reviewLine(sourceSheet)}`]),
    ...(delimiter === undefined ? [] : [`Delimiter ${reviewLine(delimiter)}`]),
    `Columns · ${headers.map((header, index) => `${index} ${reviewLine(header)}`).join(' · ')}`,
    ...rows.map(({ row, cells }) => `Row ${row} · ${cells.map(reviewLine).join(' · ')}`),
  ]);

  return { result, text: [label, ...lines].join('\n') };
}

function parseFileOptions<T>(parse: () => T) {
  try {
    return parse();
  } catch {
    throw new InvalidFinanceInput('arguments');
  }
}

async function readMapping(path: string, signal: AbortSignal): Promise<unknown> {
  const local = await inspectLocalImportFile(resolve(financeInput(importFilePath, path)));
  const bytes = await readLocalFile(local, signal);

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new Error('file_mapping_invalid');
  }
}

function parseImportOptions(args: string[]) {
  const { values } = parseFileOptions(() =>
    parseArgs({
      args,
      options: {
        batch: { type: 'string' },
        file: { type: 'string', multiple: true },
        account: { type: 'string' },
        'new-account': { type: 'string' },
        currency: { type: 'string' },
        'opening-minor': { type: 'string' },
        mapping: { type: 'string' },
        sheet: { type: 'string' },
        delimiter: { type: 'string' },
        'plan-out': { type: 'string' },
        'request-id': { type: 'string' },
        json: { type: 'boolean' },
      },
    }),
  );

  return values;
}

function destinationAccount({
  account,
  'new-account': name,
  currency,
  'opening-minor': openingMinor,
}: ReturnType<typeof parseImportOptions>) {
  if (account !== undefined) {
    if ([name, currency, openingMinor].some((option) => option !== undefined)) {
      throw new Error('file_account_option');
    }

    return { id: account };
  }

  if (name === undefined || currency === undefined) {
    throw new Error('file_account_option');
  }

  return { name, currency, openingMinor: openingMinor ?? '0' };
}

async function prepareFileImport(args: string[], context: ImportTerminalContext) {
  const { directory, signal, terminal, invoke } = context;
  const options = parseImportOptions(args);
  const { batch, file = [], mapping, sheet, delimiter, 'plan-out': planOut, 'request-id': requestId } = options;

  if (batch !== undefined) {
    throw new Error('file_batch_conflict');
  }

  const account = destinationAccount(options);

  if (file.length > 1 && [mapping, sheet, delimiter].some((option) => option !== undefined)) {
    throw new Error('file_options_require_one');
  }

  if (planOut === undefined) {
    requireTerminal(terminal);
  } else if (!planOut.length) {
    throw new InvalidFinanceInput('plan-out');
  }

  const columns = await (mapping === undefined ? undefined : readMapping(mapping, signal));
  const input = financeInput(importFileInput, {
    requestId: requestId ?? crypto.randomUUID(),
    account,
    files: file.map((path) => ({
      path: resolve(financeInput(importFilePath, path)),
      sheet,
      delimiter,
      mapping: columns,
    })),
  });

  return importFiles(
    input,
    {
      getSources: () => Promise.all(input.files.map(({ path }) => inspectLocalImportFile(path))),
      directory,
      signal,
      apply: invoke,
    },
    (part, details, apply) =>
      reviewFileImport(part, details, { ...context, invoke: apply }, planOut).catch((error: unknown) => {
        const failure = importTerminalFailure(error, signal);

        return failure.status === 'error' && error instanceof ReportedBatchNotice
          ? { ...failure, noticeReported: true }
          : failure;
      }),
  );
}

async function reviewFileImport(
  input: FileImportBatch,
  { clippedInvoiceRows, expectedOwnerRfc, statementPart }: FileImportReview,
  { directory, signal, terminal, invoke }: ImportTerminalContext,
  planOut?: string,
) {
  signal.throwIfAborted();
  const { exportPlan: _exportPlan, ...batch } = input;
  const prepared = await invoke(
    directory,
    {
      kind: 'prepare-import',
      batch: financeInput(importBatchInput, batch),
      readOnly: true,
      ...(expectedOwnerRfc !== undefined && { expectedOwnerRfc }),
    },
    signal,
  );

  if (prepared.status !== 'prepared' || !('plan' in prepared)) {
    return fileSaveResult(prepared);
  }

  const { plan } = prepared;

  if (hasOnlyRecordedFileRows(plan)) {
    return { status: 'already_applied' } as const;
  }

  if (planOut !== undefined) {
    const { summary } = importReview(plan);

    await writeExportedPlan(planOut, serializeRuntimeImportPlan(plan), signal).catch(() => {
      signal.throwIfAborted();

      throw new Error('plan_export_failed');
    });

    return { status: 'exported', path: planOut, summary } as const;
  }

  if (statementPart) {
    terminal.write(`${importReviewCopy().part(statementPart.number, statementPart.total)}\n`);
  }

  const approved = await reviewInTerminal({ kind: 'import', plan, clippedInvoiceRows }, terminal);

  signal.throwIfAborted();

  if (!approved) {
    return { status: 'declined' } as const;
  }

  const result = await invoke(
    directory,
    { kind: 'apply-plan', plan: approved.draft, importSelections: approved.selections },
    signal,
    async (notice) => approveReviewedPlan(notice, approved.digest),
  );

  return fileSaveResult(result);
}

function fileSaveResult(result: Awaited<ReturnType<ImportTerminalContext['invoke']>>) {
  if (result.status === 'needs_review' && 'unresolved' in result) {
    return {
      status: result.status,
      unresolved: result.unresolved,
      message: 'Choose an active destination account with --account and review the import again.',
    } as const;
  }

  if (result.status === 'applied' || result.status === 'already_applied') {
    return { status: result.status } as const;
  }

  throw new Error('unavailable');
}

function formatFileResult(result: Awaited<ReturnType<typeof prepareFileImport>>) {
  if ('noticeReported' in result) {
    const { noticeReported: _noticeReported, ...failure } = result;

    return { result: failure, text: '', code: 1 };
  }

  const progress = 'totalParts' in result ? `\nParts complete: ${result.completedParts} of ${result.totalParts}.` : '';
  const skipped = 'skipped' in result && result.skipped ? `\nRows skipped: ${result.skipped}.` : '';
  const response = (text: string, code = 0) => ({ result, text: `${text}${skipped}${progress}`, code });

  switch (result.status) {
    case 'applied':
      return response('Import applied.');
    case 'already_applied':
      return response('This import is already in the vault.');
    case 'declined':
      return response('Plan declined.');
    case 'cancelled':
      return response('Review cancelled.', 130);
    case 'skipped':
      return response('No rows to import.');
    case 'exported':
      return response(`Plan saved to ${safeTerminalText(result.path)}. Review with nive apply --plan.`);
    case 'needs_review':
    case 'error':
      return response(result.message, 1);
  }
}
