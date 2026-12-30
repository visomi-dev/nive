import type { Currency } from './accounts';

type GroupAmounts = Map<string | undefined, bigint>;

type SpendingMonth = {
  total: bigint;
  shared: bigint;
  days: Map<number, GroupAmounts>;
};

type SpendingEntry = {
  date: string;
  currency: Currency;
  groups?: Iterable<readonly [string | undefined, bigint]>;
  shared?: bigint;
};

export type SpendingSeries = ReadonlyMap<Currency, ReadonlyMap<string, SpendingMonth>>;

export function spendingSeries(entries: Iterable<SpendingEntry>): SpendingSeries {
  const series = new Map<Currency, Map<string, SpendingMonth>>();

  for (const { date, currency, groups, shared = 0n } of entries) {
    const month = date.slice(0, 7);
    const day = Number(date.slice(8, 10));
    const months = series.get(currency) ?? new Map<string, SpendingMonth>();
    const spending = months.get(month) ?? { total: 0n, shared: 0n, days: new Map<number, GroupAmounts>() };

    if (groups) {
      const amounts = spending.days.get(day) ?? new Map();

      for (const [group, amount] of groups) {
        spending.total += amount;
        amounts.set(group, (amounts.get(group) ?? 0n) + amount);
      }

      spending.days.set(day, amounts);
    }

    spending.shared += shared;
    months.set(month, spending);
    series.set(currency, months);
  }

  return series;
}

export function shiftSpendingMonth(month: string, offset: number): string {
  const date = new Date(`${month}-01T00:00:00Z`);

  date.setUTCMonth(date.getUTCMonth() + offset);

  return date.toISOString().slice(0, 7);
}

export function spendingMonthSeries(months: ReadonlyMap<string, SpendingMonth>, end: string, count: number) {
  return Array.from({ length: count }, (_, index) => {
    const month = shiftSpendingMonth(end, index - count + 1);

    return { month, total: months.get(month)?.total ?? 0n };
  });
}

export function spendingGroups(
  month: SpendingMonth | undefined,
  throughDay = 31,
): ReadonlyMap<string | undefined, bigint> {
  const groups: GroupAmounts = new Map();

  for (const [day, amounts] of month?.days ?? []) {
    if (day <= throughDay) {
      for (const [group, amount] of amounts) {
        groups.set(group, (groups.get(group) ?? 0n) + amount);
      }
    }
  }

  return groups;
}

export function compareSpending(months: ReadonlyMap<string, SpendingMonth>, month: string, today: string) {
  const previous = shiftSpendingMonth(month, -1);
  const current = months.get(month);
  const earlier = months.get(previous);
  // The zeroth day of the selected month is the last day of the previous month.
  const first = new Date(`${month}-01T00:00:00Z`);

  first.setUTCDate(0);

  const throughDay = month === today.slice(0, 7) ? Math.min(Number(today.slice(8)), first.getUTCDate()) : undefined;
  const currentGroups = spendingGroups(current);
  const previousGroups = spendingGroups(earlier, throughDay);
  const previousTotal = [...previousGroups.values()].reduce((sum, amount) => sum + amount, 0n);
  const total = current?.total ?? 0n;

  return {
    previous,
    throughDay,
    total,
    previousTotal,
    difference: total - previousTotal,
    shared: current?.shared ?? 0n,
    groups: [...new Set([...currentGroups.keys(), ...previousGroups.keys()])].map((name) => {
      const amount = currentGroups.get(name) ?? 0n;
      const previousAmount = previousGroups.get(name) ?? 0n;

      return { name, amount, previousAmount, difference: amount - previousAmount, present: currentGroups.has(name) };
    }),
  };
}
