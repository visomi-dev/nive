import { validateCfdiSelections } from './import-cfdi-settlement';
import { occurrenceKey, referenceKey } from './import-evidence';
import { claimKey, classifyImportReconciliation, positionKey } from './import-reconciliation';
import {
  importReconciliationPlanSchema,
  type FinalizedImportReconciliationPlan,
  type ImportReconciliationRow,
} from './import-reconciliation-plan';
import { recordedTransferClaims } from './import-transfer-reconciliation';
import type { Ledger } from './ledger';

export class DuplicateImportReferenceError extends Error {
  constructor(
    readonly first: ImportReconciliationRow['position'],
    readonly second: ImportReconciliationRow['position'],
  ) {
    super('duplicate_reference');
  }
}

function validateChoice(
  entry: ImportReconciliationRow,
  reviewed: ImportReconciliationRow,
): FinalizedImportReconciliationPlan['rows'][number] {
  const selected = reviewed.decision;

  if (
    positionKey(reviewed.position) !== positionKey(entry.position) ||
    occurrenceKey(reviewed.sourceIdentity) !== occurrenceKey(entry.sourceIdentity)
  ) {
    throw new Error('import_plan_invalid');
  }

  if (!selected) {
    if (entry.recordedOutcome && !entry.allowedChoices.length) {
      return { ...entry, recordedOutcome: entry.recordedOutcome };
    }

    throw new Error('import_decision_required');
  }

  if (!(entry.allowedChoices.includes(selected.action) && reviewed.allowedChoices.includes(selected.action))) {
    throw new Error('import_decision_invalid');
  }

  if (
    selected.action === 'link' &&
    !(entry.candidateIds.includes(selected.targetId) && reviewed.candidateIds.includes(selected.targetId))
  ) {
    throw new Error('match_invalid');
  }

  return { ...entry, decision: selected };
}

export async function validateImportReconciliation(
  ledger: Ledger,
  plan: unknown,
): Promise<FinalizedImportReconciliationPlan> {
  const submitted = importReconciliationPlanSchema.safeParse(plan);

  if (!submitted.success) {
    throw new Error('import_plan_invalid');
  }

  const { batch, rowOptions, rows } = submitted.data;
  const current = await classifyImportReconciliation(ledger, batch, rowOptions);

  if (rows.length !== current.rows.length) {
    throw new Error('import_plan_invalid');
  }

  const postedIds = new Set<string>();
  const claimedIds = recordedTransferClaims(current.rows);
  const linkedIds = new Set<string>();
  const recordedReferences = new Map<string, ImportReconciliationRow['position']>();
  const optionsByPosition = new Map(rowOptions.map((item) => [positionKey(item.position), item]));
  const finalized = current.rows.map((entry, index) => {
    const finalizedRow = validateChoice(entry, rows[index]);
    const selected = finalizedRow.decision;
    const { group, row } = entry.position;

    if (!selected) {
      return finalizedRow;
    }

    const source = batch.groups[group - 1];
    const account = source.account && 'id' in source.account ? source.account.id : group;
    const input = source.rows[row - 1];
    const reference = referenceKey({ row: input, account });

    if (selected.action !== 'skip' && reference) {
      const first = recordedReferences.get(reference);

      if (first) {
        throw new DuplicateImportReferenceError(first, entry.position);
      }

      recordedReferences.set(reference, entry.position);
    }

    if (selected.action === 'link') {
      const key = claimKey(selected.targetId, input);

      if (claimedIds.has(key)) {
        throw new Error('import_target_claimed');
      }

      claimedIds.add(key);
      linkedIds.add(selected.targetId);
    }

    const movementId = optionsByPosition.get(positionKey(entry.position))?.movementId;

    if (selected.action === 'post' && movementId) {
      postedIds.add(movementId);
    }

    return finalizedRow;
  });
  const existingIds = new Set(ledger.movements.map(({ id }) => id));

  if ([...linkedIds].some((id) => !existingIds.has(id) && !postedIds.has(id))) {
    throw new Error('match_invalid');
  }

  const approved = { ...current, rows: finalized };

  validateCfdiSelections(ledger, approved);

  return approved;
}
