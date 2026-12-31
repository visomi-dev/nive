import { spendingSeries } from '@nive/finance';

import { householdMonthSchema, type HouseholdLedger } from './household-ledger';

function countedAmount({ amountMinor, voided }: { amountMinor: string; voided?: boolean }): bigint {
  return voided ? 0n : BigInt(amountMinor);
}

function totalsByParticipant<Entry extends { amountMinor: string; voided?: boolean }>(
  entries: Entry[],
  participant: (entry: Entry) => string | undefined,
) {
  let total = BigInt(0);
  const byMember = new Map<string, bigint>();

  for (const entry of entries) {
    if (!entry.voided) {
      const id = participant(entry);
      const amount = countedAmount(entry);

      total += amount;

      if (id) {
        byMember.set(id, (byMember.get(id) ?? 0n) + amount);
      }
    }
  }

  return { total: total.toString(), byMember };
}

export function householdEntriesForMonth(ledger: HouseholdLedger, month: string) {
  const prefix = `${householdMonthSchema.parse(month)}-`;
  const inMonth = ({ date }: { date: string }) => date.startsWith(prefix);

  return { expenses: ledger.expenses.filter(inMonth), contributions: ledger.contributions.filter(inMonth) };
}

export function householdMonth(ledger: HouseholdLedger, month: string) {
  const entries = householdEntriesForMonth(ledger, month);
  const expenses = totalsByParticipant(entries.expenses, ({ payerId, accountId }) => (accountId ? undefined : payerId));
  const contributions = totalsByParticipant(entries.contributions, ({ memberId }) => memberId);

  const accounts = ledger.accounts && totalsByParticipant(entries.expenses, ({ accountId }) => accountId);

  return {
    ...(accounts && {
      accounts: ledger.accounts?.map(({ id, name }) => ({
        id,
        name,
        paidMinor: accounts.byMember.get(id)?.toString() ?? '0',
      })),
    }),
    spentMinor: expenses.total,
    contributedMinor: contributions.total,
    members: ledger.members.map((member) => ({
      ...member,
      paidMinor: expenses.byMember.get(member.id)?.toString() ?? '0',
      contributedMinor: contributions.byMember.get(member.id)?.toString() ?? '0',
    })),
  };
}

export function householdMonths(ledger: HouseholdLedger) {
  const months = new Map<string, { spent: bigint; contributed: bigint }>();

  const collect = (
    entries: { date: string; amountMinor: string; voided?: boolean }[],
    field: 'spent' | 'contributed',
  ) => {
    for (const entry of entries) {
      const { date } = entry;
      const month = date.slice(0, 7);
      const totals = months.get(month) ?? { spent: 0n, contributed: 0n };

      totals[field] += countedAmount(entry);

      months.set(month, totals);
    }
  };

  collect(ledger.expenses, 'spent');
  collect(ledger.contributions, 'contributed');

  return [...months]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([month, { spent, contributed }]) => ({
      month,
      spentMinor: spent.toString(),
      contributedMinor: contributed.toString(),
    }));
}

export function householdSpending(ledger: HouseholdLedger) {
  function* expenses() {
    // Only posted expenses enter the months list, including posted recurring expenses.
    for (const entry of ledger.expenses) {
      const amount = countedAmount(entry);

      if (amount !== 0n) {
        yield { date: entry.date, currency: ledger.currency, groups: [[entry.group, amount] as const] };
      }
    }
  }

  return spendingSeries(expenses());
}
