import { z } from 'zod';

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
  const name = account.name.toLowerCase();
  const peers = accounts.filter((other) => other.id !== account.id && other.name.toLowerCase() === name);

  if (!peers.length) {
    return account.name;
  }

  const id = account.id.replaceAll('-', '');
  const peerIds = peers.map((other) => other.id.replaceAll('-', ''));
  let length = 6;

  while (length < id.length && peerIds.some((other) => other.endsWith(id.slice(-length)))) {
    length++;
  }

  return `${account.name} (${id.slice(-length)})`;
}

export const importReconciliationTarget = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  note: movementNote,
  bankReferences: targetReferences,
  cfdiReferences: targetReferences,
  transfer: importTransferReview.optional(),
});
export type ImportReconciliationTarget = z.infer<typeof importReconciliationTarget>;

function targetDetails(
  id: string,
  date: string,
  note: string,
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
    date,
    note,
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
  const targets = ledger.movements.flatMap(({ id, movement, sources }) =>
    candidates.has(id)
      ? [targetDetails(id, movement.date, movement.note, sources, recordedTransferReview(ledger, movement))]
      : [],
  );
  const rows = new Map(plan.rows.map((entry) => [`${entry.position.group}:${entry.position.row}`, entry]));

  for (const {
    position: { group, row },
    movementId,
  } of plan.rowOptions) {
    if (movementId && candidates.has(movementId)) {
      const { date, note, source } = plan.batch.groups[group - 1].rows[row - 1];

      if (date) {
        targets.push(targetDetails(movementId, date, note, [source], rows.get(`${group}:${row}`)?.transfer));
      }
    }
  }

  return targets;
}
