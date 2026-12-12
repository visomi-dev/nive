import { type z } from 'zod';

import { isSavingsDestination, type Currency } from './accounts';
import { ledgerAccount, requireActiveAccount, type Ledger, type MovementInput } from './ledger';
import { accountValuation, savingsGoal, type savingsGoalInput } from './savings-goal-schema';

function requireSavingsAccount(ledger: Ledger, id: string) {
  const account = ledgerAccount(ledger, id);

  requireActiveAccount(account);

  if (!isSavingsDestination(account.profile)) {
    throw new Error('savings_account_required');
  }

  return account;
}

export function previousValuationMinor(
  ledger: Ledger,
  { accountId, date }: Pick<z.infer<typeof accountValuation>, 'accountId' | 'date'>,
) {
  return ledger.valuations?.find((entry) => entry.accountId === accountId && entry.date === date)?.valueMinor ?? null;
}

export function recordValuation(ledger: Ledger, input: z.infer<typeof accountValuation>): Ledger {
  const valuation = accountValuation.parse(input);

  requireSavingsAccount(ledger, valuation.accountId);

  const valuations = (ledger.valuations ?? []).filter(
    (entry) => entry.accountId !== valuation.accountId || entry.date !== valuation.date,
  );

  return { ...ledger, valuations: [...valuations, valuation] };
}

export function addSavingsGoal(ledger: Ledger, id: string, input: z.infer<typeof savingsGoalInput>): Ledger {
  const goal = savingsGoal.parse({ ...input, id });
  const account = requireSavingsAccount(ledger, goal.accountId);

  if (goal.currency !== account.currency) {
    throw new Error('goal_currency_mismatch');
  }

  if (goal.targetDate < goal.startDate) {
    throw new Error('goal_date_invalid');
  }

  if (ledger.goals?.some((entry) => entry.id === id)) {
    throw new Error('goal_duplicate');
  }

  return { ...ledger, goals: [...(ledger.goals ?? []), goal] };
}

export function savingsCashFlow(movement: MovementInput, accountId: string): bigint {
  if (movement.accountId === accountId) {
    const amount = BigInt(movement.amountMinor);

    return movement.kind === 'income' ? amount : -amount;
  }

  if (movement.kind === 'transfer' && movement.destinationId === accountId) {
    return BigInt(movement.amountMinor);
  }

  return 0n;
}

export function goalProgress(ledger: Ledger, goal: z.infer<typeof savingsGoal>, asOf?: string): string {
  let progress = 0n;

  for (const { movement, voided } of ledger.movements) {
    if (
      !voided &&
      movement.kind === 'transfer' &&
      movement.goalId === goal.id &&
      movement.date >= goal.startDate &&
      (asOf === undefined || movement.date <= asOf)
    ) {
      progress += savingsCashFlow(movement, goal.accountId);
    }
  }

  return progress.toString();
}

export function accountSavings(ledger: Ledger, accountId: string, asOf?: string) {
  const valuations = (ledger.valuations ?? [])
    .filter((value) => value.accountId === accountId && (asOf === undefined || value.date <= asOf))
    .sort((left, right) => left.date.localeCompare(right.date));
  const previous = valuations.at(-2);
  const latest = valuations.at(-1);
  let latestReturn = null;

  if (previous && latest) {
    let flows = 0n;

    // Observations close the day, so the opening date's cash flows are already in its value.
    for (const { movement, voided } of ledger.movements) {
      if (!voided && movement.date > previous.date && movement.date <= latest.date) {
        flows += savingsCashFlow(movement, accountId);
      }
    }

    latestReturn = {
      fromDate: previous.date,
      throughDate: latest.date,
      netCashFlowMinor: flows.toString(),
      returnMinor: (BigInt(latest.valueMinor) - BigInt(previous.valueMinor) - flows).toString(),
    };
  }

  const goals = (ledger.goals ?? [])
    .filter((goal) => goal.accountId === accountId)
    .map((goal) => ({ ...goal, progressMinor: goalProgress(ledger, goal, asOf) }));

  return { valuations, latestReturn, goals };
}

export function listGoals(ledger: Ledger, asOf: string, currency?: Currency) {
  return (ledger.goals ?? [])
    .filter((goal) => currency === undefined || goal.currency === currency)
    .map((goal) => ({
      ...goal,
      archived: ledgerAccount(ledger, goal.accountId).archived ?? false,
      progressMinor: goalProgress(ledger, goal, asOf),
    }));
}
