import {
  accountBalances,
  budgetLinePeriod,
  budgetPeriodKind,
  budgetsForPeriod,
  budgetPeriodContaining,
  listDebts,
  listGoals,
  listMovements,
  shoppingListsView,
  type BudgetPeriod,
  type Currency,
  type Ledger,
} from '@nive/finance';

export function totalsByCurrency<T extends { currency: Currency }>(rows: readonly T[], amount: (row: T) => string) {
  const totals = new Map<Currency, bigint>();

  for (const row of rows) {
    totals.set(row.currency, (totals.get(row.currency) ?? 0n) + BigInt(amount(row)));
  }

  return [...totals].map(([currency, minor]) => ({ currency, minor: minor.toString() }));
}

export function currentBudgetKind(ledger: Ledger | null | undefined, today: string): BudgetPeriod['kind'] {
  const periods = [
    ...(ledger?.budgets.map(budgetLinePeriod) ?? []),
    ...(ledger?.carryovers?.map(({ destination }) => destination) ?? []),
  ];
  const currentKinds = new Set(
    periods.filter(({ start, end }) => start <= today && today <= end).map(({ kind }) => kind),
  );

  return (['monthly', 'biweekly', 'weekly'] as const).find((kind) => currentKinds.has(kind)) ?? 'monthly';
}

export function personalSummary(ledger: Ledger, today: string) {
  const budgets = budgetPeriodKind.options.flatMap((kind) =>
    budgetsForPeriod(ledger, budgetPeriodContaining(kind, today), today),
  );
  const accounts = accountBalances(ledger, today);
  const goals = listGoals(ledger, today);

  return {
    movements: listMovements(ledger, { month: today.slice(0, 7) }).filter(
      ({ voided, movement }) => !voided && movement.date <= today,
    ).length,
    accounts: totalsByCurrency(
      accounts.filter(({ archived }) => !archived),
      ({ balanceMinor }) => balanceMinor,
    ),
    budgets: totalsByCurrency(
      budgets.filter(({ archived }) => !archived),
      ({ availableMinor }) => availableMinor,
    ),
    goals: totalsByCurrency(goals, ({ progressMinor }) => progressMinor),
    debts: totalsByCurrency(listDebts(ledger, today), ({ owedMinor }) => owedMinor),
    shopping: shoppingListsView(ledger, today).reduce(
      (count, list) => count + (list.archived ? 0 : list.pendingItems.length),
      0,
    ),
  };
}
