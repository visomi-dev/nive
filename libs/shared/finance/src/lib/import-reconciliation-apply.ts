import { canonicalFinanceInput, sha256 } from './digest';
import {
  importReconciliationPlanDigest,
  type FinalizedImportReconciliationPlan,
  type ImportReconciliationPlan,
  type ImportReconciliationRowOptions,
} from './import-reconciliation';
import { applyImportBudgets, attachImportSource, importDigest } from './imports';
import {
  accountInput,
  addAccount,
  ledgerMovement,
  ledgerSchema,
  movementInput,
  postMovement,
  type ImportRowOutcome,
  type Ledger,
} from './ledger';

export function importReplayDigest(batchDigest: string, rowOptions: readonly ImportReconciliationRowOptions[]) {
  const files = rowOptions
    .filter(({ file }) => file)
    .map(({ position, file }) => ({ position, file }))
    .sort((left, right) => left.position.group - right.position.group || left.position.row - right.position.row);

  // Reserve the request without turning a file replay into a legacy whole-batch match.
  return sha256(canonicalFinanceInput({ batchDigest, files }));
}

export function hasImportEffects(plan: ImportReconciliationPlan, group: number) {
  const { account, budgets } = plan.batch.groups[group - 1];

  return (
    plan.rows.some((row) => row.position.group === group && row.reason !== 'replay') ||
    (!plan.batchEffectsRecorded && Boolean(budgets.length || (account && 'name' in account)))
  );
}

export function applyImportDecisions(
  ledger: Ledger,
  approved: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
) {
  const { batch, rows, rowOptions } = approved;
  const activeGroups = batch.groups.flatMap((group, index) => {
    if (!hasImportEffects(approved, index + 1)) {
      return [];
    }

    const destination = accountIds[index];

    if (!destination) {
      throw new Error('account_missing');
    }

    return [{ ...group, accountId: destination }];
  });

  if (new Set(activeGroups.map(({ accountId }) => accountId)).size !== activeGroups.length) {
    throw new Error('account_conflict');
  }

  let next = ledger;

  for (const { account, accountId } of activeGroups) {
    if (account && 'name' in account) {
      next = addAccount(next, accountId, accountInput.parse(account));
    }
  }

  const rowOutcomes = rows.map((entry): ImportRowOutcome => {
    const outcome = reconciliationOutcome(entry, rowOptions);

    if (entry.decision?.action === 'post' && 'movementId' in outcome) {
      const { group, row } = entry.position;
      const { kind, date, amountMinor, note } = batch.groups[group - 1].rows[row - 1];
      const movement = movementInput.parse({ kind, date, amountMinor, note, accountId: accountIds[group - 1] });

      next = postMovement(next, outcome.movementId, movement);
    }

    return outcome;
  });

  // Post and categorize bank movements before attaching any linked evidence.
  for (const action of ['post', 'link'] as const) {
    for (const [
      index,
      {
        position: { group, row },
        decision,
      },
    ] of rows.entries()) {
      const outcome = rowOutcomes[index];

      if (decision?.action === action && 'movementId' in outcome) {
        const input = batch.groups[group - 1].rows[row - 1];

        next = attachImportSource(next, ledgerMovement(next, outcome.movementId), input, decision, input.source);
      }
    }
  }

  for (const { accountId, budgets } of activeGroups) {
    next = applyImportBudgets(next, accountId, budgets);
  }

  return { ledger: next, rowOutcomes };
}

export async function applyImportReconciliation(
  ledger: Ledger,
  approved: FinalizedImportReconciliationPlan,
  accountIds: readonly (string | null)[],
  finalPlanDigest?: string,
): Promise<Ledger> {
  const digest = await importDigest(approved.batch);

  if (ledger.imports.some((receipt) => receipt.digest === digest && !receipt.rowOutcomes)) {
    return ledger;
  }

  const effects = approved.batch.groups.some((_, index) => hasImportEffects(approved, index + 1));
  const fullBatch = effects && !approved.batchEffectsRecorded;
  const { ledger: next, rowOutcomes } = effects
    ? applyImportDecisions(ledger, approved, accountIds)
    : { ledger, rowOutcomes: [] };
  const outcomes = fullBatch
    ? rowOutcomes
    : [
        ...rowOutcomes.filter((_, index) => !approved.rows[index].recordedOutcome),
        ...approved.rows.flatMap(({ sourceIdentity, recordedOutcome }) =>
          sourceIdentity.kind === 'file' && recordedOutcome?.sourceIdentity.kind === 'batch'
            ? [{ ...recordedOutcome, sourceIdentity }]
            : [],
        ),
      ];

  if (!outcomes.length) {
    return ledger;
  }

  const planDigest = await (finalPlanDigest ?? importReconciliationPlanDigest(approved));
  const receiptDigest = await (fullBatch ? digest : importReplayDigest(digest, approved.rowOptions));

  return ledgerSchema.parse({
    ...next,
    imports: [
      ...next.imports,
      { id: approved.batch.requestId, digest: receiptDigest, finalPlanDigest: planDigest, rowOutcomes: outcomes },
    ],
  });
}

function reconciliationOutcome(
  entry: FinalizedImportReconciliationPlan['rows'][number],
  rowOptions: readonly ImportReconciliationRowOptions[],
): ImportRowOutcome {
  if (entry.recordedOutcome) {
    return { ...entry.recordedOutcome, sourceIdentity: entry.sourceIdentity };
  }

  const { position, sourceIdentity, decision } = entry;

  if (!decision) {
    throw new Error('import_decision_required');
  }

  if (decision.action === 'skip') {
    return { sourceIdentity, outcome: 'skip' };
  }

  const movementId =
    decision.action === 'link'
      ? decision.targetId
      : rowOptions.find((option) => option.position.group === position.group && option.position.row === position.row)
          ?.movementId;

  if (!movementId) {
    throw new Error('import_plan_invalid');
  }

  return { sourceIdentity, outcome: decision.action, movementId };
}
