import { z } from 'zod';

import { positiveMinor } from './accounts';
import { canonicalFinanceInput } from './digest';
import type { ImportReconciliationRowOptions } from './import-reconciliation';
import type { ImportBatch, ImportRow } from './imports';
import type { Ledger } from './ledger';

// Only structured locators and transaction references survive approval.
export const importSource = z.strictObject({
  format: z.enum(['csv', 'xlsx', 'pdf', 'cfdi']),
  document: z.number().int().min(1).max(50).optional(),
  row: z.number().int().min(1).max(1048576).optional(),
  sheet: z
    .string()
    .min(1)
    // Runtime 0.1.1 trims worksheet names and accepts only this character set.
    .overwrite(
      (sheet) =>
        sheet
          .trim()
          .slice(0, 31)
          .replaceAll(/[^\p{L}\p{N} _.-]/gu, '_')
          .trim() || '_',
    )
    .optional(),
  page: z.number().int().min(1).max(10000).optional(),
  reference: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/)
    .optional(),
});
export type ImportSource = z.infer<typeof importSource>;

export const transferImportSide = z.enum(['debit', 'credit']);

export const movementImportSource = importSource.extend({
  transfer: z
    .strictObject({
      accountId: z.uuid(),
      counterpartyAccountId: z.uuid(),
      side: transferImportSide,
      date: z.iso.date(),
      amountMinor: positiveMinor,
    })
    .optional(),
});
export type MovementImportSource = z.infer<typeof movementImportSource>;

export const importPlanPosition = z.strictObject({
  group: z.number().int().min(1).max(8),
  row: z.number().int().min(1).max(50),
});

export const fileImportIdentity = z.strictObject({
  kind: z.literal('file'),
  digest: z.hash('sha256'),
  position: importSource.pick({ sheet: true, page: true }).extend({ row: importSource.shape.row.unwrap() }),
});

export const importSourceIdentity = z.discriminatedUnion('kind', [
  fileImportIdentity,
  z.strictObject({ kind: z.literal('batch'), digest: z.hash('sha256'), position: importPlanPosition }),
]);
export type ImportSourceIdentity = z.infer<typeof importSourceIdentity>;

export const importRowOutcome = z.discriminatedUnion('outcome', [
  z.strictObject({ sourceIdentity: importSourceIdentity, outcome: z.enum(['pending', 'settled', 'deferred']) }),
  z.strictObject({
    sourceIdentity: importSourceIdentity,
    outcome: z.literal('skip'),
    transferClaim: z.strictObject({ movementId: z.uuid(), side: transferImportSide }).optional(),
  }),
  z.strictObject({
    sourceIdentity: importSourceIdentity,
    outcome: z.enum(['post', 'link']),
    movementId: z.uuid(),
    transferSide: transferImportSide.optional(),
  }),
]);
export type ImportRowOutcome = z.infer<typeof importRowOutcome>;

export const importReceipt = z.strictObject({
  id: z.uuid(),
  digest: z.hash('sha256'),
  finalPlanDigest: z.hash('sha256').optional(),
  rowOutcomes: z.array(importRowOutcome).max(50).optional(),
});
export type ImportReceipt = z.infer<typeof importReceipt>;

export function referenceKey({ row, account }: { row: ImportRow; account: string | number }): string | undefined {
  const reference = row.source.reference?.toLowerCase();

  if (!reference) {
    return;
  }

  if (row.source.format === 'cfdi') {
    const position = row.cfdi?.type === 'payment' ? row.source.row : null;

    return JSON.stringify(['cfdi', reference, position]);
  }

  return row.kind ? JSON.stringify([account, row.kind, reference, row.transfer?.side]) : undefined;
}

export function movementsWithReference(ledger: Ledger, account: string | number, row: ImportRow, reference: string) {
  const invoice = row.source.format === 'cfdi';

  return ledger.movements.filter(
    ({ movement, sources }) =>
      movement.accountId === account &&
      movement.kind === row.kind &&
      sources?.some(
        (source) =>
          !source.transfer && (source.format === 'cfdi') === invoice && source.reference?.toLowerCase() === reference,
      ),
  );
}

export function occurrenceKey({ kind, digest, position }: ImportSourceIdentity): string {
  return canonicalFinanceInput({ kind, digest: digest.toLowerCase(), position });
}

export function recordedImportAccounts(
  ledger: Ledger,
  rows: readonly ImportRow[],
  identities: readonly (ImportSourceIdentity | undefined)[],
): Set<string> {
  const inputs = new Map(
    identities.flatMap((identity, index) => (identity ? [[occurrenceKey(identity), rows[index]]] : [])),
  );
  const accounts = new Set<string>();

  if (!inputs.size || !ledger.history?.length) {
    return accounts;
  }

  const writes = new Map(ledger.history.map((write) => [write.digest, write.results]));
  const movements = new Map(ledger.movements.map((record) => [record.id, record]));
  const invoices = new Map(ledger.pendingCfdi?.map(({ uuid, accountId }) => [uuid, accountId]));
  const accountFor = (outcome: ImportRowOutcome, row: ImportRow) =>
    outcome.outcome === 'pending'
      ? invoices.get(row.source.reference?.toLowerCase() ?? '')
      : postedImportAccount(outcome, movements);

  for (const { finalPlanDigest, rowOutcomes } of ledger.imports) {
    const created = finalPlanDigest && writes.get(finalPlanDigest);

    if (!created || !rowOutcomes) {
      continue;
    }

    for (const outcome of rowOutcomes) {
      const row = inputs.get(occurrenceKey(outcome.sourceIdentity));

      if (!row) {
        continue;
      }

      const accountId = accountFor(outcome, row);

      if (accountId && created.some((result) => 'accountId' in result && result.accountId === accountId)) {
        accounts.add(accountId);
      }
    }
  }

  return accounts;
}

function postedImportAccount(outcome: ImportRowOutcome, movements: ReadonlyMap<string, Ledger['movements'][number]>) {
  if (outcome.outcome !== 'post' || !('movementId' in outcome)) {
    return;
  }

  const record = movements.get(outcome.movementId);
  const original = record?.revisions?.[0]?.movement ?? record?.movement;

  return outcome.transferSide === 'credit' && original?.kind === 'transfer'
    ? original.destinationId
    : original?.accountId;
}

export function reusedImportAccounts(
  ledger: Ledger,
  batch: ImportBatch,
  digest: string,
  rowOptions: readonly ImportReconciliationRowOptions[],
  outcomes: ReadonlyMap<string, ImportRowOutcome>,
) {
  return batch.groups.map(({ account, rows }, index) => {
    if (!account) {
      return null;
    }

    const identities = rows.map((_, i) => {
      const position = { group: index + 1, row: i + 1 };
      const option = rowOptions.find(
        (item) => item.position.group === position.group && item.position.row === position.row,
      );
      const batchKey = occurrenceKey({ kind: 'batch', digest, position });

      return option?.file ?? outcomes.get(batchKey)?.sourceIdentity;
    });
    const recorded = recordedImportAccounts(ledger, rows, identities);

    if ('id' in account) {
      return recorded.has(account.id) ? account.id : null;
    }

    if (recorded.size > 1) {
      throw new Error('account_conflict');
    }

    return recorded.values().next().value ?? null;
  });
}

function cfdiRowsByKey(
  batch: ImportBatch,
  batchKeys: readonly string[],
  rowOptions: readonly ImportReconciliationRowOptions[],
  type: 'pending' | 'payment',
) {
  const entries = new Map<string, ImportRow>(
    batch.groups
      .flatMap(({ rows }) => rows)
      .flatMap((row, index) => (row.cfdi?.type === type ? [[batchKeys[index], row]] : [])),
  );

  for (const {
    position: { group, row },
    file,
  } of rowOptions) {
    const input = batch.groups[group - 1]?.rows[row - 1];

    if (file && input?.cfdi?.type === type) {
      entries.set(occurrenceKey(file), input);
    }
  }

  return entries;
}

export function invoiceOnActiveMovement(ledger: Ledger, uuid?: string) {
  return (
    uuid !== undefined &&
    ledger.movements.some(
      ({ voided, sources }) =>
        !voided && sources?.some((source) => source.format === 'cfdi' && source.reference?.toLowerCase() === uuid),
    )
  );
}

export function invoiceHasCfdiPayment(
  invoice: Pick<NonNullable<Ledger['pendingCfdi']>[number], 'payments'> | undefined,
  source: ImportSource,
) {
  return invoice?.payments.some(({ uuid, row }) => uuid === source.reference?.toLowerCase() && row === source.row);
}

export function readRecordedOutcomes(
  ledger: Ledger,
  batch: ImportBatch,
  digest: string,
  rowOptions: readonly ImportReconciliationRowOptions[],
) {
  const outcomes = new Map<string, ImportRowOutcome>();
  const batchFileFallbacks = new Map<string, ImportRowOutcome>();
  const batchKeys = batch.groups.flatMap(({ rows }, group) =>
    rows.map((_, row) => occurrenceKey({ kind: 'batch', digest, position: { group: group + 1, row: row + 1 } })),
  );
  const pendingKeys = cfdiRowsByKey(batch, batchKeys, rowOptions, 'pending');
  const paymentRows = cfdiRowsByKey(batch, batchKeys, rowOptions, 'payment');
  const invoices = new Map(ledger.pendingCfdi?.map((invoice) => [invoice.uuid, invoice]));
  const voidedIds = new Set(ledger.movements.filter(({ voided }) => voided).map(({ id }) => id));
  const canRetry = (outcome: ImportRowOutcome, key: string, alias = key) => {
    if (outcome.outcome === 'deferred') {
      return true;
    }

    const payment = paymentRows.get(key) ?? paymentRows.get(alias);

    if (payment?.cfdi?.type === 'payment') {
      if (outcome.outcome === 'skip') {
        return true;
      }

      if (outcome.outcome === 'settled' || outcome.outcome === 'link') {
        // A receipt may cover only the allocations that were pending when the payment was saved.
        return payment.cfdi.allocations.some(({ invoice }) => {
          const uuid = invoice?.toLowerCase();

          return (
            uuid && !invoiceHasCfdiPayment(invoices.get(uuid), payment.source) && !invoiceOnActiveMovement(ledger, uuid)
          );
        });
      }
    }

    // Released imports can have a file receipt for a PPD invoice recorded as cash.
    const pending = pendingKeys.has(key) || pendingKeys.has(alias);

    return pending && 'movementId' in outcome && voidedIds.has(outcome.movementId);
  };
  let batchEffectsRecorded = false;
  let legacyReplay = false;

  for (const receipt of ledger.imports) {
    const fullBatch = receipt.digest === digest;

    if (fullBatch) {
      batchEffectsRecorded = true;
      legacyReplay ||= !receipt.rowOutcomes;
    }

    for (const [index, outcome] of (receipt.rowOutcomes ?? []).entries()) {
      const key = occurrenceKey(outcome.sourceIdentity);
      const batchKey = fullBatch ? batchKeys[index] : undefined;

      if (canRetry(outcome, key, batchKey)) {
        continue;
      }

      if (!outcomes.has(key)) {
        outcomes.set(key, outcome);
      }

      if (!fullBatch) {
        continue;
      }

      // Full receipts also record the batch identity through the row's position.
      if (batchKey && !outcomes.has(batchKey)) {
        outcomes.set(batchKey, outcome);
      }

      // A batch alias for a known file allows omitted metadata. Only an outcome
      // originally recorded without a file can identify a new file.
      if (outcome.sourceIdentity.kind === 'batch' && !batchFileFallbacks.has(key)) {
        batchFileFallbacks.set(key, outcome);
      }
    }
  }

  return { outcomes, batchEffectsRecorded, legacyReplay, batchFileFallbacks };
}
