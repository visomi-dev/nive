import { pendingDebtPayments, listMovements, shiftSpendingMonth, type Currency, type Ledger } from '@nive/finance';
import { pendingHouseholdPayments, type HouseholdLedger } from '@nive/household';

export type ExpenseSource = 'personal' | 'household';

export type UpcomingExpense = {
  id: string;
  source: ExpenseSource;
  kind: 'recurring' | 'purchase' | 'plan' | 'minimum' | 'payment' | 'saved';
  date: string;
  currency: Currency;
  name?: string;
  amountMinor?: string;
};

function upcomingPersonal(ledger: Ledger, months: string[], today: string): UpcomingExpense[] {
  const accounts = new Map(ledger.accounts.map((account) => [account.id, account]));
  const saved = listMovements(ledger, { kind: 'expense' }).flatMap(
    ({ id, movement, category, voided }): UpcomingExpense[] => {
      if (voided || movement.date <= today) {
        return [];
      }

      return [
        {
          id,
          source: 'personal',
          kind: 'saved',
          name: movement.note || category,
          date: movement.date,
          currency: accounts.get(movement.accountId)!.currency,
          amountMinor: movement.amountMinor,
        },
      ];
    },
  );

  const debt = pendingDebtPayments(ledger, months, today).map(
    ({ accountId, kind, name, date, currency, amountMinor }): UpcomingExpense => ({
      id: `${accountId}/${date.slice(0, 7)}`,
      source: 'personal',
      kind,
      name,
      date,
      currency,
      amountMinor,
    }),
  );

  return [...saved, ...debt];
}

function upcomingHousehold(ledger: HouseholdLedger, months: string[], today: string): UpcomingExpense[] {
  const { currency } = ledger;
  const pending = pendingHouseholdPayments(ledger, months).map((item): UpcomingExpense => ({
    id: item.kind === 'recurring' ? `${item.id}/${item.month}` : item.id,
    source: 'household',
    kind: item.kind,
    name: item.name,
    date: item.date,
    currency,
    amountMinor: item.amountMinor,
  }));
  const saved = ledger.expenses.flatMap(({ id, description, date, amountMinor, voided }): UpcomingExpense[] =>
    voided || date <= today
      ? []
      : [{ id, source: 'household', kind: 'saved', name: description, date, currency, amountMinor }],
  );

  return [...pending, ...saved];
}

export function upcomingExpenses(ledger: Ledger, household: HouseholdLedger | null, today: string): UpcomingExpense[] {
  const cutoff = new Date(`${today}T00:00:00Z`);

  cutoff.setUTCDate(cutoff.getUTCDate() + 30);

  const last = cutoff.toISOString().slice(0, 10);
  const months = [today.slice(0, 7)];

  while (months.at(-1)! < last.slice(0, 7)) {
    months.push(shiftSpendingMonth(months.at(-1)!, 1));
  }

  return [...upcomingPersonal(ledger, months, today), ...(household ? upcomingHousehold(household, months, today) : [])]
    .filter(({ date }) => date >= today && date <= last)
    .sort((left, right) => left.date.localeCompare(right.date))
    .slice(0, 5);
}
