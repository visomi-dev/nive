import { z } from 'zod';

import { distinctLedgerLabel, positiveMinor } from './accounts';
import { canonicalFinanceInput, sha256 } from './digest';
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

// A file can be imported in pieces. Structured imports without files use the
// group in the full batch receipt as their source.
export function importAccountSourceKey(identity: ImportSourceIdentity) {
  return canonicalFinanceInput({
    kind: identity.kind,
    digest: identity.digest.toLowerCase(),
    ...(identity.kind === 'batch' && { group: identity.position.group }),
  });
}

export function importAccountSourceDigest(source: string) {
  return sha256(canonicalFinanceInput({ importAccountSource: source }));
}

async function recordedImportAccounts(
  ledger: Ledger,
  identities: readonly ImportSourceIdentity[],
): Promise<Ledger['accounts']> {
  if (!ledger.history?.length) {
    return [];
  }

  const sources = new Set(identities.map(importAccountSourceKey));
  const sourceDigests = await Promise.all([...sources].map(importAccountSourceDigest));
  const digests = new Set(sourceDigests);

  // Earlier file imports stored account creation against the whole plan.
  for (const { finalPlanDigest, rowOutcomes } of ledger.imports) {
    if (
      finalPlanDigest &&
      rowOutcomes?.some(({ sourceIdentity }) => sources.has(importAccountSourceKey(sourceIdentity)))
    ) {
      digests.add(finalPlanDigest);
    }
  }

  const ids = new Set(
    ledger.history.flatMap(({ digest, results }) =>
      digests.has(digest) ? results.flatMap((result) => ('accountId' in result ? [result.accountId] : [])) : [],
    ),
  );

  return ledger.accounts.filter(({ id }) => ids.has(id));
}

export class ImportAccountAlreadyCreated extends Error {
  constructor(
    readonly group: number,
    readonly accounts: string[],
  ) {
    super('import_account_already_created');
  }
}

export async function checkImportAccountCreation(
  ledger: Ledger,
  batch: ImportBatch,
  digest: string,
  optionsByPosition: ReadonlyMap<string, ImportReconciliationRowOptions>,
) {
  const receipt = ledger.imports.find((item) => item.digest === digest);
  let offset = 0;

  for (const [index, { account, rows }] of batch.groups.entries()) {
    const group = index + 1;

    if (account && 'name' in account) {
      const identities = rows.flatMap((_, i): ImportSourceIdentity[] => {
        const position = { group, row: i + 1 };
        const file = optionsByPosition.get(`${group}:${i + 1}`)?.file;
        const saved = receipt?.rowOutcomes?.[offset + i]?.sourceIdentity;
        const batchIdentity = { kind: 'batch' as const, digest, position };

        if (!file) {
          return [saved ?? batchIdentity];
        }

        return saved?.kind === 'batch' ? [file, batchIdentity] : [file];
      });
      const existing = await recordedImportAccounts(ledger, identities);

      if (existing.length) {
        throw new ImportAccountAlreadyCreated(
          group,
          existing.map((item) => distinctLedgerLabel(ledger.accounts, item)),
        );
      }
    }

    offset += rows.length;
  }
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
