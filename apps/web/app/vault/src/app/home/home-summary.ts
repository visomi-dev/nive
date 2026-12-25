import { budgetPeriodContaining, budgetsForPeriod, listMovements, type Ledger } from '@nive/finance';

import type { welcomeExpenseDefaults } from '../onboarding/welcome/welcome-budget';

type ExpenseDefaults = NonNullable<ReturnType<typeof welcomeExpenseDefaults>>;

export function homeBalance(ledger: Ledger, defaults: ExpenseDefaults, today: string) {
  const period = budgetPeriodContaining(defaults.period, today);
  const budgets = budgetsForPeriod(ledger, period, today).filter(
    (line) => line.budget && !line.archived && line.currency === defaults.currency,
  );

  const main = budgets.find((line) => line.accountId === defaults.accountId && line.category === defaults.category);

  if (!main) {
    return null;
  }

  // Budget availability already includes spending and approved carryover. Sum its exact minor units.
  const available = budgets.reduce((total, line) => total + BigInt(line.availableMinor), 0n);
  const days = (Date.parse(period.end) - Date.parse(today)) / 86_400_000 + 1;

  return {
    amountMinor: (available < 0n ? -available : available).toString(),
    overspent: available < 0n,
    currency: defaults.currency,
    count: budgets.length,
    days,
  };
}

export function recentExpenses(ledger: Ledger, today: string) {
  const accounts = new Map(ledger.accounts.map((account) => [account.id, account]));

  return listMovements(ledger, { kind: 'expense' })
    .filter(({ movement, voided }) => !voided && movement.date <= today)
    .reverse()
    .sort((left, right) => right.movement.date.localeCompare(left.movement.date, 'en'))
    .slice(0, 3)
    .map((entry) => ({ ...entry, account: accounts.get(entry.movement.accountId)! }));
}
