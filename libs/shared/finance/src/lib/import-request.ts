import { canonicalFinanceInput, sha256 } from './digest';
import { ImportAccountAlreadyCreated, occurrenceKey, readRecordedOutcomes } from './import-evidence';
import {
  classifyImportReconciliation,
  type ImportReconciliationPlan,
  type ImportReconciliationRowOptions,
} from './import-reconciliation';
import { importDigest, type ImportBatch } from './imports';
import { ledgerSchema, type ImportRowOutcome, type ImportSourceIdentity, type Ledger } from './ledger';

export function importReplayDigest(
  batchDigest: string,
  rowOptions: readonly ImportReconciliationRowOptions[],
  paymentsInCurrentBalance = false,
) {
  const files = rowOptions
    .filter(({ file }) => file)
    .map(({ position, file }) => ({ position, file }))
    .sort((left, right) => left.position.group - right.position.group || left.position.row - right.position.row);

  // Reserve the request without turning a file replay into a legacy whole-batch match.
  return sha256(
    canonicalFinanceInput({ batchDigest, files, ...(paymentsInCurrentBalance && { paymentsInCurrentBalance }) }),
  );
}

export async function checkImportRequest(
  ledger: Ledger,
  batch: ImportBatch,
  digest: string,
  rowOptions: readonly ImportReconciliationRowOptions[],
) {
  const previous = ledger.imports.find(({ id }) => id === batch.requestId);

  if (!previous) {
    return false;
  }

  if (!batch.paymentsInCurrentBalance && previous.digest === digest) {
    const matchesFiles = rowOptions.every(({ file }, index) => {
      const saved = previous.rowOutcomes?.[index]?.sourceIdentity;

      return !file || saved?.kind !== 'file' || canonicalFinanceInput(file) === canonicalFinanceInput(saved);
    });

    if (matchesFiles) {
      return true;
    }
  } else {
    const requestDigest = await importReplayDigest(digest, rowOptions, batch.paymentsInCurrentBalance);

    if (previous.digest === requestDigest) {
      return true;
    }
  }

  throw new Error('import_conflict');
}

export async function recordImportReplay(
  ledger: Ledger,
  batch: ImportBatch,
  rowOptions: readonly ImportReconciliationRowOptions[],
): Promise<Ledger> {
  const digest = await importDigest(batch);
  const replay = await classifyImportReconciliation(
    ledger,
    batch,
    rowOptions.map(({ position, file }) => ({ position, file })),
  ).catch((error: unknown) => {
    // The caller already verified the approval for this saved request.
    if (error instanceof ImportAccountAlreadyCreated) {
      return null;
    }

    throw error;
  });
  const aliases = replay ? missingImportAliases(ledger, replay, digest) : [];

  if (!aliases.length) {
    return ledger;
  }

  const receiptDigest = await importReplayDigest(digest, rowOptions);

  // Keep the original request receipt and its approval binding intact.
  return ledgerSchema.parse({
    ...ledger,
    imports: [...ledger.imports, { id: crypto.randomUUID(), digest: receiptDigest, rowOutcomes: aliases }],
  });
}

export function missingImportAliases(
  ledger: Ledger,
  { batch, rows, rowOptions }: ImportReconciliationPlan,
  digest: string,
) {
  const { outcomes } = readRecordedOutcomes(ledger, batch, digest, rowOptions);

  return rows.flatMap(({ position, sourceIdentity, recordedOutcome }): ImportRowOutcome[] => {
    if (!recordedOutcome) {
      return [];
    }

    const batchIdentity = { kind: 'batch' as const, digest, position };
    const identities: ImportSourceIdentity[] =
      sourceIdentity.kind === 'file' ? [sourceIdentity, batchIdentity] : [batchIdentity];

    return identities.flatMap((identity) =>
      outcomes.has(occurrenceKey(identity)) ? [] : [{ ...recordedOutcome, sourceIdentity: identity }],
    );
  });
}
