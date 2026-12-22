import { z } from 'zod';

import { distinctLedgerLabel, positiveMinor } from './accounts';
import type { ImportReconciliationPlan } from './import-reconciliation';
import { importSource, movementNote, type ImportSource, type Ledger, type MovementInput } from './ledger';

const targetReferences = z.array(importSource.shape.reference.unwrap()).min(1).max(32).optional();

export const importAccountReviewLabel = z.string().trim().min(1).max(115);
export const importTransferReview = z.strictObject({ from: importAccountReviewLabel, to: importAccountReviewLabel });
export type ImportTransferReview = z.infer<typeof importTransferReview>;

export function importAccountLabel(
  accounts: Ledger['accounts'],
  account: Pick<Ledger['accounts'][number], 'name' | 'id'>,
) {
  return distinctLedgerLabel(accounts, account);
}

export const importReconciliationTarget = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  amountMinor: positiveMinor.optional(),
  note: movementNote,
  bankReferences: targetReferences,
  cfdiReferences: targetReferences,
  transfer: importTransferReview.optional(),
});
export type ImportReconciliationTarget = z.infer<typeof importReconciliationTarget>;

function targetDetails(
  id: string,
  values: Pick<ImportReconciliationTarget, 'date' | 'amountMinor' | 'note'>,
  sources: ImportSource[] = [],
  transfer?: ImportTransferReview,
): ImportReconciliationTarget {
  const bankReferences = new Set<string>();
  const cfdiReferences = new Set<string>();

  for (const { format, reference } of sources) {
    if (reference) {
      (format === 'cfdi' ? cfdiReferences : bankReferences).add(reference);
    }
  }

  return {
    id,
    date: values.date,
    ...(values.amountMinor && { amountMinor: values.amountMinor }),
    note: values.note,
    ...(bankReferences.size && { bankReferences: [...bankReferences] }),
    ...(cfdiReferences.size && { cfdiReferences: [...cfdiReferences] }),
    ...(transfer && { transfer }),
  };
}

export function recordedTransferReview(ledger: Ledger, movement: MovementInput | undefined) {
  if (movement?.kind !== 'transfer') {
    return undefined;
  }

  const from = ledger.accounts.find(({ id }) => id === movement.accountId);
  const to = ledger.accounts.find(({ id }) => id === movement.destinationId);

  return from && to
    ? { from: importAccountLabel(ledger.accounts, from), to: importAccountLabel(ledger.accounts, to) }
    : undefined;
}

export function importReconciliationTargets(ledger: Ledger, plan: ImportReconciliationPlan) {
  const candidates = new Set(plan.rows.flatMap(({ candidateIds }) => candidateIds));
  // Payment proposals can differ in amount. Only include amounts in payment plans,
  // since released runtimes use a strict target schema for ordinary imports.
  const paymentCandidates = new Set(
    plan.rows.flatMap(({ candidateIds, paymentKind }) => (paymentKind ? candidateIds : [])),
  );
  const targets = ledger.movements.flatMap(({ id, movement, sources }) =>
    candidates.has(id)
      ? [
          targetDetails(
            id,
            { ...movement, amountMinor: paymentCandidates.has(id) ? movement.amountMinor : undefined },
            sources,
            recordedTransferReview(ledger, movement),
          ),
        ]
      : [],
  );
  const rows = new Map(plan.rows.map((entry) => [`${entry.position.group}:${entry.position.row}`, entry]));

  for (const {
    position: { group, row },
    movementId,
  } of plan.rowOptions) {
    if (movementId && candidates.has(movementId)) {
      const { date, amountMinor, note, source } = plan.batch.groups[group - 1].rows[row - 1];

      if (date && amountMinor) {
        targets.push(
          targetDetails(
            movementId,
            { date, amountMinor: paymentCandidates.has(movementId) ? amountMinor : undefined, note },
            [source],
            rows.get(`${group}:${row}`)?.transfer,
          ),
        );
      }
    }
  }

  return targets;
}
