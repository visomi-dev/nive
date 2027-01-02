import { setTimeout as delay } from 'node:timers/promises';

import { canonicalFinanceInput, maxPersonalImportRows, sha256 } from '@nive/finance';

import type { RuntimeImportBatch, RuntimeImportPlan } from './import-plan';
import type { CallPersonalVault } from './vault-socket';

type StatementRow = RuntimeImportBatch['groups'][number]['rows'][number];
type StatementBatch = RuntimeImportBatch & { exportPlan?: boolean };
export type StatementPart = { number: number; total: number };

export function hasOnlyRecordedFileRows(plan: RuntimeImportPlan) {
  return plan.rows.every(
    ({ recordedOutcome, allowedChoices }) => !allowedChoices.length && recordedOutcome?.sourceIdentity.kind === 'file',
  );
}

// Keep all occurrences of a bank reference together so a repeated reference
// still needs the same review when its source rows straddle a part boundary.
export function splitStatementRows(rows: readonly StatementRow[]) {
  const occurrences = new Set<string>();
  const groups = new Map<string | number, StatementRow[]>();

  for (const [index, row] of rows.entries()) {
    const occurrence = canonicalFinanceInput(row.file);

    if (occurrences.has(occurrence)) {
      throw new Error('import_source_conflict');
    }

    occurrences.add(occurrence);

    const reference = row.source.reference?.toLowerCase();
    const key = reference && row.kind ? `${row.kind}:${reference}` : index;
    const group = groups.get(key) ?? [];

    group.push(row);
    groups.set(key, group);

    if (group.length > maxPersonalImportRows) {
      throw new Error('file_reference_limit');
    }
  }

  const parts: StatementRow[][] = [];
  let part: StatementRow[] = [];

  for (const group of groups.values()) {
    if (part.length + group.length > maxPersonalImportRows) {
      parts.push(part);
      part = [];
    }

    part.push(...group);
  }

  return [...parts, part];
}

async function partRequestId(requestId: string, part: number) {
  const digest = await sha256(canonicalFinanceInput({ statementImport: requestId, part }));

  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

const retryRateLimit =
  (apply: CallPersonalVault): CallPersonalVault =>
  async (...args) => {
    try {
      const result = await apply(...args);

      return result;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'rate_limited') {
        throw error;
      }

      await delay(60_000, undefined, { signal: args[2] });

      return apply(...args);
    }
  };

export async function reviewStatementParts<Result extends { status: string } | { error: string }>(
  batch: StatementBatch,
  signal: AbortSignal,
  apply: CallPersonalVault,
  review: (part: StatementBatch, position: StatementPart, invoke: CallPersonalVault) => Promise<Result>,
) {
  const [{ account, rows }] = batch.groups;

  if (!account || !('id' in account)) {
    throw new Error('file_destination_required');
  }

  const parts = splitStatementRows(rows);
  const retry = retryRateLimit(apply);
  let saved = 0;
  let alreadyImported = 0;

  for (const [index, part] of parts.entries()) {
    const progress = {
      totalParts: parts.length,
      completedParts: index,
      reviewedRows: saved,
      alreadyImportedRows: alreadyImported,
    };

    if (signal.aborted) {
      return { status: 'cancelled', ...progress } as const;
    }

    const requestId = await partRequestId(batch.requestId, index + 1);
    const result = await review(
      {
        requestId,
        exportPlan: batch.exportPlan,
        groups: [{ account, rows: part, budgets: [] }],
      },
      { number: index + 1, total: parts.length },
      retry,
    );

    if (!('status' in result)) {
      return { ...result, ...progress };
    }

    if (result.status === 'already_applied') {
      alreadyImported += part.length;
    } else if (result.status === 'applied') {
      saved += part.length;
    } else {
      return { ...result, ...progress };
    }
  }

  return {
    status: saved ? 'applied' : 'already_applied',
    totalParts: parts.length,
    completedParts: parts.length,
    reviewedRows: saved,
    alreadyImportedRows: alreadyImported,
  } as const;
}
