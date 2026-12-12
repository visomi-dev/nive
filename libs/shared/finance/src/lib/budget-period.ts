import { z } from 'zod';

export const budgetPeriodKind = z.enum(['weekly', 'biweekly', 'monthly']);
export type BudgetPeriodKind = z.infer<typeof budgetPeriodKind>;

export const budgetPeriodSchema = z.strictObject({
  kind: budgetPeriodKind,
  start: z.iso.date(),
  end: z.iso.date(),
});
export type BudgetPeriod = z.infer<typeof budgetPeriodSchema>;

export function localCalendarDate(now = new Date()): string {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0'))
    .join('-');
}

export function calendarMonthIndex(date: string): number {
  const [year, month] = date.split('-').map(Number);

  return year * 12 + month;
}

export function inCurrentOrPreviousMonth(date: string, today: string): boolean {
  const gap = calendarMonthIndex(today) - calendarMonthIndex(date);

  return gap === 0 || gap === 1;
}

function shiftDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);

  value.setUTCDate(value.getUTCDate() + days);

  return value.toISOString().split('T')[0];
}

export function budgetPeriodContaining(kind: BudgetPeriodKind, date: string): BudgetPeriod {
  z.iso.date().parse(date);

  if (kind === 'weekly') {
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const start = shiftDays(date, -((weekday + 6) % 7));

    return { kind, start, end: shiftDays(start, 6) };
  }

  const month = date.slice(0, 7);
  const end = new Date(`${month}-01T00:00:00Z`);

  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const monthEnd = end.toISOString().slice(0, 10);

  if (kind === 'biweekly') {
    if (date.slice(8) <= '15') {
      return { kind, start: `${month}-01`, end: `${month}-15` };
    }

    return { kind, start: `${month}-16`, end: monthEnd };
  }

  return { kind, start: `${month}-01`, end: monthEnd };
}

export function nextBudgetPeriod(period: BudgetPeriod): BudgetPeriod {
  return budgetPeriodContaining(period.kind, shiftDays(period.end, 1));
}

export function previousBudgetPeriod(period: BudgetPeriod): BudgetPeriod {
  return budgetPeriodContaining(period.kind, shiftDays(period.start, -1));
}

type BudgetPeriodFields = { month?: string; periodKind?: BudgetPeriodKind; periodStart?: string };

export function validBudgetPeriod({ month, periodKind, periodStart }: BudgetPeriodFields): boolean {
  if (periodStart === undefined) {
    return month !== undefined && (periodKind === undefined || periodKind === 'monthly');
  }

  if (!z.iso.date().safeParse(periodStart).success) {
    return false;
  }

  const kind = periodKind ?? 'monthly';
  const monthMatches = kind === 'monthly' && periodStart === `${month}-01`;

  return (month === undefined || monthMatches) && budgetPeriodContaining(kind, periodStart).start === periodStart;
}

export function budgetLinePeriod(line: BudgetPeriodFields): BudgetPeriod {
  return budgetPeriodContaining(line.periodKind ?? 'monthly', line.periodStart ?? `${line.month}-01`);
}

export function budgetChainKey(account: string, category: string): string {
  return JSON.stringify([account, category]);
}
