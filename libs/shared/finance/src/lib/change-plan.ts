import { z } from 'zod';

import { setAccountProfile } from './account-profile';
import { signedTotalMinor } from './accounts';
import { bootstrapDigest, bootstrapListing, bootstrapSummary, type BootstrapPlan } from './bootstrap';
import { inCurrentOrPreviousMonth, localCalendarDate } from './budget-period';
import { applyCarryover, carryoverExplanation } from './budgets';
import { ownerRfc } from './cfdi-evidence';
import { applyGoalContributions, goalContributionReview } from './goal-contributions';
import { debtPlanCancellation, debtPlanProposal } from './debt-plan-schema';
import { applyDebtPlan, cancelDebtPlan, debtPlanReview, forecastDebtPlan } from './debt-plans';
import { expenseItemReview, notItemizedMinor } from './expense-items';
import { canonicalFinanceInput, reviewLine, sha256 } from './digest';
import {
  accountInput,
  accountAmounts,
  ledgerSchema,
  accountProfile,
  addAccount,
  archiveAccount,
  carryoverProposal,
  categorizeMovement,
  editMovement,
  ledgerLabel,
  ledgerAccount,
  ledgerMovement,
  markHouseholdWithdrawal,
  movementChanges,
  movementInput,
  periodBudget,
  postMovement,
  renameAccount,
  setAccountBalance,
  setBudget,
  voidMovement,
  type Ledger,
  type writeReference,
} from './ledger';
import { accountValuation, goalContributionProposal, savingsGoalInput } from './savings-goal-schema';
import { addSavingsGoal, previousValuationMinor, recordValuation } from './savings-goals';
import { applyShoppingOperation, shoppingOperations } from './shopping';

export const financeOperations = {
  add_account: z.strictObject({
    kind: z.literal('add_account'),
    account: accountInput,
    accountId: z.uuid().optional(),
  }),
  set_owner_rfc: z.strictObject({ kind: z.literal('set_owner_rfc'), rfc: ownerRfc.nullable() }),
  rename_account: z.strictObject({ kind: z.literal('rename_account'), accountId: z.uuid(), name: ledgerLabel }),
  archive_account: z.strictObject({ kind: z.literal('archive_account'), accountId: z.uuid() }),
  set_account_balance: z.strictObject({
    kind: z.literal('set_account_balance'),
    accountId: z.uuid(),
    balanceMinor: signedTotalMinor,
  }),
  set_account_profile: z.strictObject({
    kind: z.literal('set_account_profile'),
    accountId: z.uuid(),
    profile: accountProfile.nullable(),
  }),
  record_valuation: z.strictObject({
    kind: z.literal('record_valuation'),
    valuation: accountValuation,
    expectedPreviousMinor: accountValuation.shape.valueMinor.nullable().optional(),
  }),
  add_goal: z.strictObject({ kind: z.literal('add_goal'), goal: savingsGoalInput, goalId: z.uuid().optional() }),
  add_transaction: z.strictObject({
    kind: z.literal('add_transaction'),
    movementId: z.uuid().optional(),
    movement: movementInput,
    category: ledgerLabel.optional(),
  }),
  edit_transaction: z.strictObject({
    kind: z.literal('edit_transaction'),
    movementId: z.uuid(),
    changes: movementChanges,
  }),
  categorize_transaction: z.strictObject({
    kind: z.literal('categorize_transaction'),
    movementId: z.uuid(),
    category: ledgerLabel.nullable(),
  }),
  void_transaction: z.strictObject({ kind: z.literal('void_transaction'), movementId: z.uuid() }),
  mark_household_withdrawal: z.strictObject({ kind: z.literal('mark_household_withdrawal'), movementId: z.uuid() }),
  set_budget: z.strictObject({ kind: z.literal('set_budget'), budget: periodBudget }),
  apply_carryover: z.strictObject({ kind: z.literal('apply_carryover'), proposal: carryoverProposal }),
  approve_debt_plan: z.strictObject({ kind: z.literal('approve_debt_plan'), proposal: debtPlanProposal }),
  cancel_debt_plan: z.strictObject({ kind: z.literal('cancel_debt_plan'), cancellation: debtPlanCancellation }),
  approve_goal_contributions: z.strictObject({
    kind: z.literal('approve_goal_contributions'),
    proposal: goalContributionProposal,
  }),
  ...shoppingOperations,
};

export const financeOperation = z.discriminatedUnion('kind', [
  financeOperations.add_account,
  financeOperations.rename_account,
  financeOperations.set_owner_rfc,
  financeOperations.archive_account,
  financeOperations.set_account_balance,
  financeOperations.set_account_profile,
  financeOperations.record_valuation,
  financeOperations.add_goal,
  financeOperations.add_transaction,
  financeOperations.edit_transaction,
  financeOperations.categorize_transaction,
  financeOperations.void_transaction,
  financeOperations.mark_household_withdrawal,
  financeOperations.set_budget,
  financeOperations.apply_carryover,
  financeOperations.approve_debt_plan,
  financeOperations.cancel_debt_plan,
  financeOperations.approve_goal_contributions,
  financeOperations.create_shopping_list,
  financeOperations.update_shopping_list,
  financeOperations.record_purchase,
]);
export type FinanceOperation = z.infer<typeof financeOperation>;

export const changePlanSchema = z.strictObject({
  requestId: z.uuid(),
  operations: z.array(financeOperation).min(1).max(2300),
});
export type ChangePlan = z.infer<typeof changePlanSchema>;
export type ReviewPlan = { kind: 'bootstrap'; plan: BootstrapPlan } | { kind: 'changes'; plan: ChangePlan };

export function serializeChangePlan(plan: ChangePlan): string {
  return canonicalFinanceInput(changePlanSchema.parse(plan));
}

export function changePlanDigest(plan: ChangePlan): Promise<string> {
  return sha256(serializeChangePlan(plan));
}

const labels: Record<FinanceOperation['kind'], string> = {
  add_account: 'Add account',
  rename_account: 'Rename account',
  set_owner_rfc: 'Save your RFC',
  archive_account: 'Archive account',
  set_account_balance: 'Set current balance',
  set_account_profile: 'Set account profile',
  record_valuation: 'Record account valuation',
  add_goal: 'Add savings goal',
  add_transaction: 'Add transaction',
  edit_transaction: 'Edit transaction',
  categorize_transaction: 'Categorize transaction',
  void_transaction: 'Void transaction',
  mark_household_withdrawal: 'Mark as Household withdrawal',
  set_budget: 'Set budget',
  apply_carryover: 'Apply carryover',
  approve_debt_plan: 'Approve debt payoff',
  cancel_debt_plan: 'Cancel debt payoff',
  approve_goal_contributions: 'Approve goal contributions',
  create_shopping_list: 'Create shopping list',
  update_shopping_list: 'Update shopping list',
  record_purchase: 'Record purchase',
};
const clearOwnerRfcLabel = 'Clear your saved RFC';

export function changePlanSummary({ operations }: ChangePlan): string {
  const counts = new Map<string, number>();

  for (const operation of operations) {
    const label =
      operation.kind === 'set_owner_rfc' && operation.rfc === null ? clearOwnerRfcLabel : labels[operation.kind];

    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  return [...counts].map(([label, count]) => `${label} × ${count}`).join(', ');
}

export function changePlanListing(plan: ChangePlan, balanceReviews?: ReadonlyMap<number, string>): string[] {
  return plan.operations.flatMap(
    (operation, index) =>
      balanceReviews?.get(index) ??
      (operation.kind === 'set_owner_rfc' && operation.rfc === null
        ? `${clearOwnerRfcLabel}.`
        : operationReview(operation)),
  );
}

function operationReview(operation: FinanceOperation): string | string[] {
  if (operation.kind === 'apply_carryover') {
    const { accountName, category } = operation.proposal;

    return carryoverExplanation({
      ...operation.proposal,
      accountName: reviewLine(accountName),
      category: reviewLine(category),
    });
  }

  if (operation.kind === 'approve_debt_plan') {
    const { snapshot } = operation.proposal;

    return debtPlanReview(snapshot, forecastDebtPlan(snapshot).forecast);
  }

  if (operation.kind === 'cancel_debt_plan') {
    const { currency, startMonth } = operation.cancellation;

    return `Cancel ${currency} debt payoff from ${startMonth} onward. Earlier months stay as approved.`;
  }

  if (operation.kind === 'approve_goal_contributions') {
    const { terms, estimate } = operation.proposal;

    return goalContributionReview(terms, estimate);
  }

  if (operation.kind === 'record_valuation') {
    const { valuation, expectedPreviousMinor } = operation;
    const previous = expectedPreviousMinor === null ? 'none for this date' : expectedPreviousMinor;

    return [
      `${labels[operation.kind]} ${reviewLine(valuation)}`,
      `Expected previous value (minor units): ${previous ?? 'review required'}`,
    ];
  }

  if (operation.kind === 'add_transaction' && operation.movement.kind === 'expense' && operation.movement.items) {
    return [`${labels[operation.kind]} ${reviewLine(operation.movement)}`, ...expenseItemReview(operation.movement)];
  }

  if (operation.kind === 'edit_transaction' && operation.changes.items !== undefined) {
    const { changes, movementId } = operation;
    const items = changes.items ?? [];
    const itemizedMinor = -notItemizedMinor({ amountMinor: '0', items });
    const breakdown = changes.amountMinor
      ? expenseItemReview({ items, amountMinor: changes.amountMinor })
      : [`Items: ${items.length} · Not itemized: saved expense total less ${itemizedMinor} minor units`];

    return [`${labels[operation.kind]} ${reviewLine({ movementId, changes })}`, ...breakdown];
  }

  const { kind, ...details } = operation;

  return `${labels[kind]} ${reviewLine(details)}`;
}

export async function reviewDetails(review: ReviewPlan) {
  if (review.kind === 'bootstrap') {
    const digest = await bootstrapDigest(review.plan);

    return {
      digest,
      summary: bootstrapSummary(review.plan),
      listing: bootstrapListing(review.plan),
    };
  }

  const digest = await changePlanDigest(review.plan);

  return {
    digest,
    summary: changePlanSummary(review.plan),
    listing: changePlanListing(review.plan),
  };
}

export function classifyFinanceChange(
  ledger: Ledger,
  operations: readonly FinanceOperation[],
  today: string,
): 'daily' | 'sensitive' {
  if (operations.length > 1) {
    return 'sensitive';
  }

  const [operation] = operations;

  if (!operation) {
    return 'daily';
  }

  return classifySingleChange(ledger, operation, today);
}

const sensitiveChanges = new Set<FinanceOperation['kind']>([
  'archive_account',
  'set_account_balance',
  'set_account_profile',
  'record_valuation',
  'add_goal',
  'void_transaction',
  'mark_household_withdrawal',
  'apply_carryover',
  'approve_debt_plan',
  'cancel_debt_plan',
  'approve_goal_contributions',
  'set_owner_rfc',
]);

function classifySingleChange(ledger: Ledger, operation: FinanceOperation, today: string) {
  switch (operation.kind) {
    case 'add_account':
      return operation.account.profile ? 'sensitive' : 'daily';
    case 'edit_transaction':
      return classifyMovementEdit(ledger, operation, today);
    default:
      return sensitiveChanges.has(operation.kind) ? 'sensitive' : 'daily';
  }
}

function classifyMovementEdit(
  ledger: Ledger,
  operation: Extract<FinanceOperation, { kind: 'edit_transaction' }>,
  today: string,
): 'daily' | 'sensitive' {
  const { accountId, destinationId, amountMinor, date, goalId } = operation.changes;

  if ([accountId, destinationId, amountMinor, date, goalId].every((value) => value === undefined)) {
    return 'daily';
  }

  const originalDate = ledgerMovement(ledger, operation.movementId).movement.date;
  const localDate = z.iso.date().parse(today);
  const originalInWindow = inCurrentOrPreviousMonth(originalDate, localDate);
  const proposedInWindow = inCurrentOrPreviousMonth(date ?? originalDate, localDate);

  return originalInWindow && proposedInWindow ? 'daily' : 'sensitive';
}

export function previousFinanceWrite(ledger: Ledger, requestId: string, digest: string, valuationIntent = false) {
  const existing = ledger.history?.find((entry) => entry.requestId === requestId);

  if (existing && existing.digest !== digest && !(valuationIntent && existing.valuationIntentDigest === digest)) {
    throw new Error('request_conflict');
  }

  return existing?.results;
}

export async function applyFinanceOperation(
  ledger: Ledger,
  operation: FinanceOperation,
  newId: () => string,
  today = localCalendarDate(new Date()),
): Promise<{
  ledger: Ledger;
  reference: z.infer<typeof writeReference>;
}> {
  switch (operation.kind) {
    case 'add_account': {
      const accountId = operation.accountId ?? newId();

      return { ledger: addAccount(ledger, accountId, operation.account), reference: { accountId } };
    }
    case 'set_owner_rfc':
      return {
        ledger: ledgerSchema.parse({ ...ledger, ownerRfc: operation.rfc ?? undefined }),
        reference: { setting: 'owner_rfc' },
      };
    case 'rename_account':
      return {
        ledger: renameAccount(ledger, operation.accountId, operation.name),
        reference: { accountId: operation.accountId },
      };
    case 'archive_account':
      return {
        ledger: archiveAccount(ledger, operation.accountId, today),
        reference: { accountId: operation.accountId },
      };
    case 'set_account_profile':
      return {
        ledger: setAccountProfile(ledger, operation.accountId, operation.profile, today),
        reference: { accountId: operation.accountId },
      };
    case 'add_transaction': {
      const movementId = operation.movementId ?? newId();

      return {
        ledger: postMovement(ledger, movementId, operation.movement, operation.category),
        reference: { movementId },
      };
    }
    case 'edit_transaction':
      return {
        ledger: editMovement(ledger, operation.movementId, operation.changes),
        reference: { movementId: operation.movementId },
      };
    case 'categorize_transaction':
      return {
        ledger: categorizeMovement(ledger, operation.movementId, operation.category),
        reference: { movementId: operation.movementId },
      };
    case 'void_transaction':
      return { ledger: voidMovement(ledger, operation.movementId), reference: { movementId: operation.movementId } };
    case 'mark_household_withdrawal':
      return {
        ledger: markHouseholdWithdrawal(ledger, operation.movementId),
        reference: { movementId: operation.movementId },
      };
    default:
      return applyPlanningOperation(ledger, operation, newId, today);
  }
}

type PlanningKind =
  | 'set_account_balance'
  | 'record_valuation'
  | 'add_goal'
  | 'set_budget'
  | 'apply_carryover'
  | 'approve_debt_plan'
  | 'cancel_debt_plan'
  | 'approve_goal_contributions'
  | keyof typeof shoppingOperations;

async function applyPlanningOperation(
  ledger: Ledger,
  operation: Extract<FinanceOperation, { kind: PlanningKind }>,
  newId: () => string,
  today: string,
) {
  switch (operation.kind) {
    case 'set_account_balance':
      return {
        ledger: setAccountBalance(ledger, operation.accountId, operation.balanceMinor, today),
        reference: { accountId: operation.accountId },
      };
    case 'record_valuation':
      if (operation.expectedPreviousMinor !== previousValuationMinor(ledger, operation.valuation)) {
        throw new Error('valuation_stale');
      }

      return {
        ledger: recordValuation(ledger, operation.valuation),
        reference: { accountId: operation.valuation.accountId },
      };
    case 'add_goal': {
      const goalId = operation.goalId ?? newId();

      return { ledger: addSavingsGoal(ledger, goalId, operation.goal), reference: { goalId } };
    }
    case 'set_budget':
      return { ledger: setBudget(ledger, operation.budget), reference: { accountId: operation.budget.accountId } };
    case 'apply_carryover': {
      const applied = await applyCarryover(ledger, operation.proposal, today);

      return {
        ledger: applied,
        reference: { accountId: operation.proposal.accountId },
      };
    }
    case 'approve_debt_plan': {
      const updated = await applyDebtPlan(ledger, operation.proposal, today);

      return {
        ledger: updated,
        reference: { debtPlanCurrency: operation.proposal.snapshot.currency },
      };
    }
    case 'cancel_debt_plan': {
      const updated = await cancelDebtPlan(ledger, operation.cancellation, today);

      return {
        ledger: updated,
        reference: { debtPlanCurrency: operation.cancellation.currency },
      };
    }
    case 'approve_goal_contributions': {
      const updated = await applyGoalContributions(ledger, operation.proposal, today);

      return {
        ledger: updated,
        reference: { goalContributionCurrency: operation.proposal.terms.currency },
      };
    }
    default:
      return applyShoppingOperation(ledger, operation, newId);
  }
}

type AppliedChangePlan = {
  ledger: Ledger;
  results: z.infer<typeof writeReference>[];
  balanceReviews?: ReadonlyMap<number, string>;
};

export async function applyChangePlan(
  ledger: Ledger,
  input: ChangePlan,
  approvedDigest: string,
  newId: () => string,
  today = localCalendarDate(new Date()),
): Promise<AppliedChangePlan> {
  const plan = changePlanSchema.parse(input);
  const digest = await changePlanDigest(plan);

  if (digest !== approvedDigest) {
    throw new Error('plan_changed');
  }

  const previous = previousFinanceWrite(ledger, plan.requestId, digest);

  if (previous) {
    return { ledger, results: previous };
  }

  let updated = ledger;
  const results: z.infer<typeof writeReference>[] = [];
  const balanceReviews = new Map<number, string>();

  for (const [index, operation] of plan.operations.entries()) {
    const applied = await applyFinanceOperation(updated, operation, newId, today);

    if (operation.kind === 'set_account_balance') {
      const { id, name, currency } = ledgerAccount(updated, operation.accountId);
      const before = accountAmounts(updated, today).get(id)!;

      balanceReviews.set(
        index,
        `Set current balance for ${reviewLine(name)} (${id}) on ${today}: ${before} → ${operation.balanceMinor} ${currency} minor units`,
      );
    }

    updated = applied.ledger;

    results.push(applied.reference);
  }

  const [operation] = plan.operations;
  let valuationIntentDigest: string | undefined;

  if (plan.operations.length === 1 && operation.kind === 'record_valuation') {
    const intentDigest = await changePlanDigest({
      requestId: plan.requestId,
      operations: [{ kind: operation.kind, valuation: operation.valuation }],
    });

    valuationIntentDigest = intentDigest;
  }

  const receipt = {
    requestId: plan.requestId,
    digest,
    results,
    ...(valuationIntentDigest && { valuationIntentDigest }),
  };

  return {
    ledger: { ...updated, history: [...(updated.history ?? []), receipt] },
    results,
    ...(balanceReviews.size && { balanceReviews }),
  };
}
