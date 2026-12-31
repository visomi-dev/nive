import {
  approvedDebtPayments,
  budgetPeriodContaining,
  debtDueDate as monthlyDueDate,
  debtTransfersInPeriod,
  effectiveDebtPlans,
  listDebts,
  listMovements,
  shiftSpendingMonth,
  type Currency,
  type Ledger,
} from '@nive/finance';
import { dueRecurring, purchaseEstimate, type HouseholdLedger } from '@nive/household';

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

function upcomingDebtPayments(ledger: Ledger, months: string[], today: string): UpcomingExpense[] {
  const debts = listDebts(ledger, today).filter(({ owedMinor }) => owedMinor !== '0');

  return months.flatMap((month) => {
    const period = budgetPeriodContaining('monthly', `${month}-01`);
    const approved = new Map<string, bigint>();

    for (const plan of effectiveDebtPlans(ledger, month)) {
      if ('debts' in plan) {
        for (const [accountId, amount] of approvedDebtPayments(plan).get(month) ?? []) {
          approved.set(accountId, amount);
        }
      }
    }

    const paid = debtTransfersInPeriod(ledger, period, month, today);

    return debts.flatMap(({ accountId, accountName, profile, currency }): UpcomingExpense[] => {
      const date = monthlyDueDate(month, profile.paymentDay);
      const planned = approved.get(accountId);
      const card = profile.subtype === 'credit_card';
      const minimum = BigInt(card ? profile.minimumPaymentMinor : profile.fixedPaymentMinor);
      const minimumKind = card ? 'minimum' : 'payment';
      const remaining = (planned ?? minimum) - (paid.get(accountId) ?? 0n);

      return remaining > 0n
        ? [
            {
              id: `${accountId}/${month}`,
              source: 'personal',
              kind: planned === undefined ? minimumKind : 'plan',
              name: accountName,
              date,
              currency,
              amountMinor: remaining.toString(),
            },
          ]
        : [];
    });
  });
}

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

  return [...saved, ...upcomingDebtPayments(ledger, months, today)];
}

function upcomingHousehold(ledger: HouseholdLedger, months: string[], today: string): UpcomingExpense[] {
  const { currency } = ledger;
  const recurring = months.flatMap((month) =>
    dueRecurring(ledger, month).map(({ id, description, dayOfMonth, amountMinor }): UpcomingExpense => ({
      id: `${id}/${month}`,
      source: 'household',
      kind: 'recurring',
      name: description,
      date: monthlyDueDate(month, dayOfMonth),
      currency,
      amountMinor,
    })),
  );
  const purchases = (ledger.plannedPurchases ?? []).flatMap((purchase): UpcomingExpense[] =>
    purchase.archived || purchase.expenseId
      ? []
      : [
          {
            id: purchase.id,
            source: 'household',
            kind: 'purchase',
            name: purchase.name,
            date: purchase.date,
            currency,
            amountMinor: purchaseEstimate(purchase)?.toString(),
          },
        ],
  );
  const saved = ledger.expenses.flatMap(({ id, description, date, amountMinor, voided }): UpcomingExpense[] =>
    voided || date <= today
      ? []
      : [{ id, source: 'household', kind: 'saved', name: description, date, currency, amountMinor }],
  );

  return [...recurring, ...purchases, ...saved];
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
