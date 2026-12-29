import { householdMonthSchema, type HouseholdLedger } from './household-ledger';

function totalsByParticipant<Entry extends { amountMinor: string; voided?: boolean }>(
  entries: Entry[],
  participant: (entry: Entry) => string,
) {
  let total = BigInt(0);
  const byMember = new Map<string, bigint>();

  for (const entry of entries) {
    if (!entry.voided) {
      const id = participant(entry);
      const amount = BigInt(entry.amountMinor);

      total += amount;
      byMember.set(id, (byMember.get(id) ?? BigInt(0)) + amount);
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
  const expenses = totalsByParticipant(entries.expenses, ({ payerId }) => payerId);
  const contributions = totalsByParticipant(entries.contributions, ({ memberId }) => memberId);

  return {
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
    for (const { date, amountMinor, voided } of entries) {
      const month = date.slice(0, 7);
      const totals = months.get(month) ?? { spent: 0n, contributed: 0n };

      if (!voided) {
        totals[field] += BigInt(amountMinor);
      }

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
