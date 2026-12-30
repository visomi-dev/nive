import { budgetsForPeriod, listMovements, type BudgetPeriod, type Currency, type Ledger } from '@nive/finance';

import { activeBudgetPeriods } from '../finance/personal/personal-summary';

function budgetFigures(
  ledger: Ledger,
  periods: BudgetPeriod[],
  today: string,
  preferredCurrency: Currency | undefined,
  amount: 'availableMinor' | 'plannedMinor',
) {
  const totals = new Map<Currency, { minor: bigint; count: number; ends: Set<string> }>();

  for (const period of periods) {
    for (const line of budgetsForPeriod(ledger, period, today)) {
      if (line.archived || !line.budget) {
        continue;
      }

      const total = totals.get(line.currency) ?? { minor: 0n, count: 0, ends: new Set<string>() };

      total.minor += BigInt(line[amount]);
      total.count++;
      total.ends.add(period.end);
      totals.set(line.currency, total);
    }
  }

  return [...totals]
    .sort(
      ([left, a], [right, b]) =>
        Number(right === preferredCurrency) - Number(left === preferredCurrency) ||
        b.count - a.count ||
        left.localeCompare(right, 'en'),
    )
    .map(([currency, { minor, count, ends }]) => ({
      currency,
      amountMinor: (minor < 0n ? -minor : minor).toString(),
      overspent: minor < 0n,
      count,
      days: ends.size === 1 ? (Date.parse([...ends][0]) - Date.parse(today)) / 86_400_000 + 1 : null,
    }));
}

export function homeBudget(ledger: Ledger, today: string, signupCurrency?: Currency) {
  const periods = activeBudgetPeriods(ledger);
  const current = periods.filter(({ start, end }) => start <= today && end >= today);

  if (current.length) {
    return {
      kind: 'current' as const,
      figures: budgetFigures(ledger, current, today, signupCurrency, 'availableMinor'),
    };
  }

  const next = periods
    .filter(({ start }) => start > today)
    .map(({ start }) => start)
    .sort()[0];

  if (next) {
    const upcoming = periods.filter(({ start }) => start === next);

    return {
      kind: 'future' as const,
      start: next,
      schedule: upcoming.length === 1 ? upcoming[0].kind : null,
      figures: budgetFigures(ledger, upcoming, today, signupCurrency, 'plannedMinor'),
    };
  }

  const last = periods
    .map(({ end }) => end)
    .sort()
    .at(-1);

  return last ? { kind: 'ended' as const, end: last } : null;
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
