import { z } from 'zod';

import { distinctLedgerLabel, positiveMinor, type Currency } from './accounts';
import { canonicalFinanceInput, sha256 } from './digest';
import { maxPersonalImportCandidates, maxPersonalImportRows } from './import-limits';
import type { ImportReconciliationRow, ImportReconciliationRowOptions } from './import-reconciliation';
import type { ImportBatch, ImportRow } from './imports';
import type { Ledger, MovementInput } from './ledger';

const invoiceMatchDaysBefore = 35;
const invoiceMatchDaysAfter = 7;
const millisecondsPerDay = 86_400_000;

// Only structured locators and transaction references survive approval.
export const importSource = z.strictObject({
  format: z.enum(['csv', 'xlsx', 'pdf', 'cfdi']),
  document: z.number().int().min(1).max(50).optional(),
  row: z.number().int().min(1).max(1048576).optional(),
  sheet: z
    .string()
    .min(1)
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
  row: z.number().int().min(1).max(maxPersonalImportRows),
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

export const importReceipt = z
  .strictObject({
    id: z.uuid(),
    digest: z.hash('sha256'),
    finalPlanDigest: z.hash('sha256').optional(),
    rowOutcomes: z.array(importRowOutcome).max(maxPersonalImportRows).optional(),
  })
  .refine(({ rowOutcomes, finalPlanDigest }) => rowOutcomes !== undefined || finalPlanDigest !== undefined);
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

function bankMatchKey(account: string | number, kind: ImportRow['kind'], date: string | null, amount: string | null) {
  return JSON.stringify([account, kind, date, amount]);
}

export function bankMatches(ledger: Ledger) {
  const byReference = new Map<string, Ledger['movements']>();
  const withoutReference = new Map<string, Ledger['movements']>();

  const add = (index: Map<string, Ledger['movements']>, key: string, entry: Ledger['movements'][number]) => {
    const matches = index.get(key);

    if (matches) {
      matches.push(entry);
    } else {
      index.set(key, [entry]);
    }
  };

  for (const entry of ledger.movements) {
    const { accountId, kind, date, amountMinor } = entry.movement;

    if (kind === 'transfer') {
      continue;
    }

    const references = new Set(
      entry.sources?.flatMap((source) =>
        !source.transfer && source.format !== 'cfdi' && source.reference ? [source.reference.toLowerCase()] : [],
      ),
    );

    for (const reference of references) {
      add(byReference, JSON.stringify([accountId, kind, reference]), entry);
    }

    if (!entry.voided && !entry.sources?.some((source) => source.format !== 'cfdi' && source.reference)) {
      add(withoutReference, bankMatchKey(accountId, kind, date, amountMinor), entry);
    }
  }

  return { byReference, withoutReference };
}

export function matchingValues(row: ImportRow, movement: MovementInput, account: string | number) {
  return movement.accountId === account && movement.kind === row.kind && movement.amountMinor === row.amountMinor;
}

export function classifyUnrecordedImportRow(
  ledger: Ledger,
  { row, account }: { row: ImportRow; account: string | number },
  claimedIds: ReadonlySet<string>,
  unreferenced: ReturnType<typeof bankMatches>['withoutReference'],
): Pick<ImportReconciliationRow, 'reason' | 'allowedChoices' | 'decision'> & { candidateIds?: string[] } {
  const invoice = row.source.format === 'cfdi';
  const reference = row.source.reference;

  const matches =
    !invoice && reference
      ? (unreferenced.get(bankMatchKey(account, row.kind, row.date, row.amountMinor)) ?? [])
      : ledger.movements.filter(
          ({ voided, movement }) =>
            !voided && matchingValues(row, movement, account) && (invoice || movement.date === row.date),
        );
  let candidates = matches.filter(
    ({ id, category }) => !claimedIds.has(id) && (!category || !row.category || category === row.category),
  );

  if (invoice && row.date && candidates.length > maxPersonalImportCandidates) {
    // ISO calendar dates parse at UTC midnight.
    const invoiceDate = Date.parse(row.date);
    const earliest = invoiceDate - invoiceMatchDaysBefore * millisecondsPerDay;
    const latest = invoiceDate + invoiceMatchDaysAfter * millisecondsPerDay;
    const nearby = candidates.filter(({ movement }) => {
      const date = Date.parse(movement.date);

      return date >= earliest && date <= latest;
    });

    // Preserve the overflow for the existing limit if the window finds no matches.
    if (nearby.length) {
      candidates = nearby;
    }
  }

  if (invoice || matches.length) {
    return {
      reason: invoice ? 'cfdi_evidence' : 'possible_match',
      allowedChoices: candidates.length ? ['post', 'skip', 'link'] : ['post', 'skip'],
      candidateIds: candidates.map(({ id }) => id),
    };
  }

  if (
    !reference &&
    ledger.movements.some(
      ({ voided, revisions }) =>
        !voided &&
        revisions?.some(({ movement }) => matchingValues(row, movement, account) && movement.date === row.date),
    )
  ) {
    return { reason: 'historical_match', allowedChoices: ['post', 'skip'] };
  }

  return { reason: 'new', allowedChoices: ['post', 'skip'], decision: { action: 'post' } };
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

// Match file rows by their full locator. Structured imports without files use
// the group in the full batch receipt as their source.
export function importAccountSourceKey(identity: ImportSourceIdentity) {
  if (identity.kind === 'file') {
    return occurrenceKey(identity);
  }

  return canonicalFinanceInput({
    kind: identity.kind,
    digest: identity.digest.toLowerCase(),
    group: identity.position.group,
  });
}

export function importAccountSourceDigest(source: string) {
  return sha256(canonicalFinanceInput({ importAccountSource: source }));
}

function importRowRecordedInAccount(
  ledger: Ledger,
  accountId: string,
  outcome: ImportRowOutcome,
  source: ImportSource | undefined,
) {
  if ('movementId' in outcome) {
    const saved = ledger.movements.find(({ id }) => id === outcome.movementId);
    const movement = saved?.revisions?.[0]?.movement ?? saved?.movement;

    return movement?.kind === 'transfer' && outcome.transferSide === 'credit'
      ? movement.destinationId === accountId
      : movement?.accountId === accountId;
  }

  if (!source || outcome.outcome === 'skip' || outcome.outcome === 'deferred') {
    return false;
  }

  return ledger.pendingCfdi?.some(
    (invoice) =>
      invoice.accountId === accountId &&
      (outcome.outcome === 'pending'
        ? invoice.uuid === source.reference?.toLowerCase()
        : invoiceHasCfdiPayment(invoice, source)),
  );
}

async function recordedImportAccounts(
  ledger: Ledger,
  rows: readonly { identity: ImportSourceIdentity; source: ImportSource }[],
  proposedCurrency: Currency | null,
): Promise<Ledger['accounts']> {
  if (!ledger.history?.length) {
    return [];
  }

  const sources = new Set(rows.map(({ identity }) => importAccountSourceKey(identity)));
  const sourceByIdentity = new Map(rows.map(({ identity, source }) => [occurrenceKey(identity), source]));
  const sourceEntries = await Promise.all(
    [...sources].map(async (source) => {
      const digest = await importAccountSourceDigest(source);

      return [source, digest] as const;
    }),
  );
  const sourceDigests = new Map(sourceEntries);
  const outcomesByDigest = new Map<string, ImportRowOutcome[]>(
    [...sourceDigests.values()].map((digest) => [digest, []]),
  );

  // Earlier file imports stored account creation against the whole plan.
  for (const { finalPlanDigest, rowOutcomes } of ledger.imports) {
    for (const outcome of rowOutcomes ?? []) {
      const digest = sourceDigests.get(importAccountSourceKey(outcome.sourceIdentity));

      if (!digest) {
        continue;
      }

      outcomesByDigest.get(digest)?.push(outcome);

      if (finalPlanDigest) {
        const outcomes = outcomesByDigest.get(finalPlanDigest) ?? [];

        outcomes.push(outcome);
        outcomesByDigest.set(finalPlanDigest, outcomes);
      }
    }
  }

  const accounts = new Map(ledger.accounts.map((account) => [account.id, account]));
  const ids = new Set(
    ledger.history.flatMap(({ digest, results }) => {
      const outcomes = outcomesByDigest.get(digest);

      if (!outcomes) {
        return [];
      }

      return results.flatMap((result) => {
        const account = 'accountId' in result && accounts.get(result.accountId);

        // Skipped rows still protect the opening balance of a same-currency destination.
        if (
          account &&
          (account.currency === proposedCurrency ||
            outcomes.some((outcome) =>
              importRowRecordedInAccount(
                ledger,
                account.id,
                outcome,
                sourceByIdentity.get(occurrenceKey(outcome.sourceIdentity)),
              ),
            ))
        ) {
          return [account.id];
        }

        return [];
      });
    }),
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
      const sources = rows.flatMap(({ source }, i) => {
        const position = { group, row: i + 1 };
        const file = optionsByPosition.get(`${group}:${i + 1}`)?.file;
        const saved = receipt?.rowOutcomes?.[offset + i]?.sourceIdentity;
        const batchIdentity = { kind: 'batch' as const, digest, position };

        if (!file) {
          return [{ identity: saved ?? batchIdentity, source }];
        }

        return (saved?.kind === 'batch' ? [file, batchIdentity] : [file]).map((identity) => ({ identity, source }));
      });
      const existing = await recordedImportAccounts(ledger, sources, account.currency);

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
) {
  const entries = new Map<string, ImportRow>(
    batch.groups
      .flatMap(({ rows }) => rows)
      .flatMap((row, index) => (row.source.format === 'cfdi' ? [[batchKeys[index], row]] : [])),
  );

  for (const {
    position: { group, row },
    file,
  } of rowOptions) {
    const input = batch.groups[group - 1]?.rows[row - 1];

    if (file && input?.source.format === 'cfdi') {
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
  const cfdiRows = cfdiRowsByKey(batch, batchKeys, rowOptions);
  const invoices = new Map(ledger.pendingCfdi?.map((invoice) => [invoice.uuid, invoice]));
  const voidedIds = new Set(ledger.movements.filter(({ voided }) => voided).map(({ id }) => id));
  const canRetry = (outcome: ImportRowOutcome, key: string, alias = key) => {
    if (outcome.outcome === 'deferred') {
      return true;
    }

    const row = cfdiRows.get(key) ?? cfdiRows.get(alias);

    if (row && outcome.outcome === 'skip') {
      return true;
    }

    if (row?.cfdi?.type === 'payment' && (outcome.outcome === 'settled' || outcome.outcome === 'link')) {
      // A receipt may cover only the allocations that were pending when the payment was saved.
      return row.cfdi.allocations.some(({ invoice }) => {
        const uuid = invoice?.toLowerCase();

        return uuid && !invoiceHasCfdiPayment(invoices.get(uuid), row.source) && !invoiceOnActiveMovement(ledger, uuid);
      });
    }

    // Released imports can have a file receipt for a PPD invoice recorded as cash.
    return row?.cfdi?.type === 'pending' && 'movementId' in outcome && voidedIds.has(outcome.movementId);
  };
  let batchEffectsRecorded = false;
  const receiptOnlyReplay = ledger.imports.some(
    (receipt) =>
      receipt.digest === digest && receipt.finalPlanDigest !== undefined && receipt.rowOutcomes === undefined,
  );

  for (const receipt of ledger.imports) {
    const fullBatch = receipt.digest === digest;

    if (fullBatch) {
      batchEffectsRecorded = true;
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

  return { outcomes, batchEffectsRecorded, receiptOnlyReplay, batchFileFallbacks };
}
