import {
  accountBalances,
  budgetLinePeriod,
  budgetPeriodKind,
  budgetsForPeriod,
  budgetPeriodContaining,
  isSavingsDestination,
  listDebts,
  listGoals,
  listMovements,
  shoppingListsView,
  type BudgetPeriod,
  type Currency,
  type Ledger,
} from '@nive/finance';

export function activeBudgetPeriods(ledger: Ledger): BudgetPeriod[] {
  const accounts = new Set(ledger.accounts.filter(({ archived }) => !archived).map(({ id }) => id));
  const periods = new Map<string, BudgetPeriod>();

  for (const budget of ledger.budgets) {
    if (accounts.has(budget.accountId)) {
      const period = budgetLinePeriod(budget);

      periods.set(`${period.kind}:${period.start}`, period);
    }
  }

  return [...periods.values()];
}

export function hasSavingsGoal(ledger: Ledger): boolean {
  return (
    ledger.goals?.some(({ accountId }) =>
      ledger.accounts.some(
        ({ id, archived, profile }) => id === accountId && !archived && isSavingsDestination(profile),
      ),
    ) ?? false
  );
}

export function hasDebtPlan(ledger: Ledger, today: string, includeScheduled = false): boolean {
  const plans = ledger.debtPlans ?? [];
  const month = today.slice(0, 7);
  const current = plans.filter(({ startMonth }) => startMonth <= month);

  return plans.some(
    (plan) =>
      'debts' in plan &&
      (includeScheduled || plan.startMonth <= month) &&
      plan.debts.some(({ accountId }) => ledger.accounts.some(({ id, archived }) => id === accountId && !archived)) &&
      current.every((later) => later.currency !== plan.currency || later.startMonth <= plan.startMonth),
  );
}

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

export function recordedOwed(account: ReturnType<typeof accountBalances>[number]): string | null {
  return account.profile?.kind === 'debt' && account.balanceMinor.startsWith('-')
    ? account.balanceMinor.slice(1)
    : null;
}

export function personalAccountBalances(ledger: Ledger, today: string) {
  const incoming = new Set<string>();

  for (const { movement, voided } of ledger.movements) {
    if (!voided && movement.date <= today) {
      if (movement.kind === 'income') {
        incoming.add(movement.accountId);
      } else if (movement.kind === 'transfer') {
        incoming.add(movement.destinationId);
      }
    }
  }

  return accountBalances(ledger, today).map((account, index) => ({
    ...account,
    withoutBalance:
      !account.profile &&
      ledger.accounts[index].openingMinor === '0' &&
      BigInt(account.balanceMinor) <= 0n &&
      !incoming.has(account.id),
  }));
}

export function personalSummary(ledger: Ledger, today: string) {
  const budgets = budgetPeriodKind.options.flatMap((kind) =>
    budgetsForPeriod(ledger, budgetPeriodContaining(kind, today), today),
  );
  const accounts = personalAccountBalances(ledger, today);
  const goals = listGoals(ledger, today);

  return {
    movements: listMovements(ledger, { month: today.slice(0, 7) }).filter(
      ({ voided, movement }) => !voided && movement.date <= today,
    ).length,
    accounts: totalsByCurrency(
      accounts.filter(({ archived, withoutBalance }) => !archived && !withoutBalance),
      ({ balanceMinor }) => balanceMinor,
    ),
    missingBalances: accounts.some(({ archived, withoutBalance }) => !archived && withoutBalance),
    budgets: totalsByCurrency(
      budgets.filter(({ archived, budget }) => !archived && budget),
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
