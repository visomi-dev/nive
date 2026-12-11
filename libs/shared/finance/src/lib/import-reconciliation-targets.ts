import { z } from 'zod';

import type { ImportReconciliationPlan } from './import-reconciliation';
import { importSource, movementNote, type ImportSource, type Ledger } from './ledger';

const targetReferences = z.array(importSource.shape.reference.unwrap()).min(1).max(32).optional();

export const importReconciliationTarget = z.strictObject({
  id: z.uuid(),
  date: z.iso.date(),
  note: movementNote,
  bankReferences: targetReferences,
  cfdiReferences: targetReferences,
});
export type ImportReconciliationTarget = z.infer<typeof importReconciliationTarget>;

function targetDetails(
  id: string,
  date: string,
  note: string,
  sources: ImportSource[] = [],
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
  };
}

export function importReconciliationTargets(ledger: Ledger, plan: ImportReconciliationPlan) {
  const candidates = new Set(plan.rows.flatMap(({ candidateIds }) => candidateIds));
  const targets = ledger.movements.flatMap(({ id, movement: { date, note }, sources }) =>
    candidates.has(id) ? [targetDetails(id, date, note, sources)] : [],
  );

  for (const {
    position: { group, row },
    movementId,
  } of plan.rowOptions) {
    if (movementId && candidates.has(movementId)) {
      const { date, note, source } = plan.batch.groups[group - 1].rows[row - 1];

      if (date) {
        targets.push(targetDetails(movementId, date, note, [source]));
      }
    }
  }

  return targets;
}
