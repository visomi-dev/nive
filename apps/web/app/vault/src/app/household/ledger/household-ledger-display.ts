import { actionRowIcons } from '@nive/web-angular/shared/action-row/action-row';
import { compareSpending, shiftSpendingMonth, type Currency } from '@nive/finance';
import {
  householdEntriesForMonth,
  type householdMonth,
  householdMonths,
  householdMonthSchema,
  type HouseholdContribution,
  type HouseholdEntryKind,
  type HouseholdExpense,
  type HouseholdLedger,
} from '@nive/household';

import { formatLedgerDate, formatLedgerMoney } from '../../finance/personal/ledger-view';
import { extent, spendingComparisonText } from '../../shared/spending-charts/spending-presentation';

export type Entry = HouseholdExpense | HouseholdContribution;
export type ListedEntry = { kind: HouseholdEntryKind; entry: Entry; memberId: string; text: string };

export function listedEntry(entry: Entry): ListedEntry {
  return 'payerId' in entry
    ? { kind: 'expense', entry, memberId: entry.payerId, text: entry.description }
    : { kind: 'contribution', entry, memberId: entry.memberId, text: entry.note ?? '' };
}

export const householdShortcuts = [
  { path: '/household/purchases', icon: actionRowIcons.basket, label: $localize`:@@householdPurchases:Shopping` },
  { path: '/household/expenses/charts', icon: actionRowIcons.chart, label: $localize`:@@spendingCharts:Charts` },
  {
    path: '/household/expenses/recurring',
    icon: actionRowIcons.repeat,
    label: $localize`:@@householdRecurringShortcut:Recurring`,
  },
  {
    path: '/household/settings',
    icon: actionRowIcons.settings,
    label: $localize`:@@householdSettingsShortcut:Settings`,
  },
];

export function householdMonthChoices(ledger: HouseholdLedger, locale: string) {
  const money = (value: string) => formatLedgerMoney(value, ledger.currency, locale, 'own', true);

  return householdMonths(ledger).map(({ month, spentMinor, contributedMinor }) => ({
    value: month,
    label: formatLedgerDate(month, locale, true),
    total: money(spentMinor),
    contribution: contributedMinor === '0' ? undefined : money(contributedMinor),
  }));
}

export function householdComparison(
  months: Parameters<typeof compareSpending>[0],
  month: string,
  today: string,
  currency: Currency,
  locale: string,
): string {
  const previous = shiftSpendingMonth(month, -1);

  if (
    !householdMonthSchema.safeParse(previous).success ||
    (!months.get(month)?.total && !months.get(previous)?.total)
  ) {
    return '';
  }

  const comparison = compareSpending(months, month, today);

  return spendingComparisonText(
    comparison,
    new Intl.DateTimeFormat(locale, { month: 'long', timeZone: 'UTC' }).format(new Date(`${previous}-01T00:00:00Z`)),
    currency,
    locale,
  );
}

export function householdPaidShares({ accounts, members, spentMinor }: ReturnType<typeof householdMonth>) {
  const total = BigInt(spentMinor);

  return [
    ...members.map((member) => ({ ...member, share: extent(BigInt(member.paidMinor), total) })),
    ...(accounts ?? [])
      .filter(({ paidMinor }) => paidMinor !== '0')
      .map((account) => ({
        ...account,
        contributedMinor: '0',
        share: extent(BigInt(account.paidMinor), total),
      })),
  ];
}

export function householdRows(ledger: HouseholdLedger, month: string) {
  const { expenses, contributions } = householdEntriesForMonth(ledger, month);

  return [...expenses.reverse().map(listedEntry), ...contributions.reverse().map(listedEntry)].sort((a, b) =>
    b.entry.date.localeCompare(a.entry.date),
  );
}

export function entriesByDay(rows: ListedEntry[]) {
  const days = new Map<string, ListedEntry[]>();

  for (const row of rows) {
    const day = days.get(row.entry.date);

    if (day) {
      day.push(row);
    } else {
      days.set(row.entry.date, [row]);
    }
  }

  return Array.from(days, ([date, entries]) => ({ date, entries }));
}

export function findHouseholdEntry(ledger: HouseholdLedger, fragment: string | null): ListedEntry | undefined {
  if (fragment?.startsWith('expense-')) {
    const entry = ledger.expenses.find(({ id }) => id === fragment.slice('expense-'.length));

    return entry && listedEntry(entry);
  }

  if (fragment?.startsWith('contribution-')) {
    const entry = ledger.contributions.find(({ id }) => id === fragment.slice('contribution-'.length));

    return entry && listedEntry(entry);
  }

  return undefined;
}
