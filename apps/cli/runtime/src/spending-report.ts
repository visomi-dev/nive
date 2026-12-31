import {
  compareSpending,
  currency,
  formatMoney,
  period,
  safeTerminalText,
  type Currency,
  type SpendingSeries,
} from '@nive/finance';
import { z } from 'zod';

// A comparison always needs a previous month representable as YYYY-MM.
export const spendingMonthSelection = z.strictObject({ month: period.regex(/^(?!0000-01$)/).optional() });
export const reportMinor = z.string().regex(/^(0|-?[1-9][0-9]*)$/);

export const spendingReportSchema = z.strictObject({
  month: period,
  spending: z.array(
    z.strictObject({
      currency,
      previousMonth: period,
      previousThroughDay: z.int().min(1).max(31).optional(),
      totalMinor: reportMinor,
      previousTotalMinor: reportMinor,
      differenceMinor: reportMinor,
      sharedMinor: reportMinor,
      groups: z.array(
        z.strictObject({
          name: z.string().optional(),
          amountMinor: reportMinor,
          previousAmountMinor: reportMinor,
          differenceMinor: reportMinor,
          present: z.boolean(),
        }),
      ),
    }),
  ),
});

type SpendingReport = z.infer<typeof spendingReportSchema>;

export function spendingReport(
  series: SpendingSeries,
  month: string,
  today: string,
  currencies: readonly Currency[],
): SpendingReport {
  return {
    month,
    spending: currencies.map((code) => {
      const comparison = compareSpending(series.get(code) ?? new Map(), month, today);

      return {
        currency: code,
        previousMonth: comparison.previous,
        ...(comparison.throughDay !== undefined && { previousThroughDay: comparison.throughDay }),
        totalMinor: comparison.total.toString(),
        previousTotalMinor: comparison.previousTotal.toString(),
        differenceMinor: comparison.difference.toString(),
        sharedMinor: comparison.shared.toString(),
        groups: comparison.groups.map(({ name, amount, previousAmount, difference, present }) => ({
          ...(name !== undefined && { name }),
          amountMinor: amount.toString(),
          previousAmountMinor: previousAmount.toString(),
          differenceMinor: difference.toString(),
          present,
        })),
      };
    }),
  };
}

export function formatSpendingReport({ month, spending }: SpendingReport): string {
  return [
    month,
    ...spending.flatMap((report) => {
      const { currency: code, previousMonth, previousThroughDay } = report;
      const money = (minor: string) => `${code} ${formatMoney(minor, code)}`;
      const prior =
        previousThroughDay === undefined ? previousMonth : `${previousMonth} through day ${previousThroughDay}`;

      return [
        `Spent ${money(report.totalMinor)} · ${prior} ${money(report.previousTotalMinor)} · Change ${money(report.differenceMinor)}`,
        ...(report.sharedMinor === '0' ? [] : [`For the Household ${money(report.sharedMinor)}`]),
        ...report.groups.map(
          ({ name, amountMinor, previousAmountMinor, differenceMinor }) =>
            `  ${safeTerminalText(name ?? 'No group')} · ${money(amountMinor)} · Previous ${money(previousAmountMinor)} · Change ${money(differenceMinor)}`,
        ),
      ];
    }),
    ...(spending.length ? [] : ['No spending data.']),
  ].join('\n');
}
