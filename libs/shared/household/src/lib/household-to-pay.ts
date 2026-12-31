import {
  budgetPeriodContaining,
  debtDueDate as monthlyDueDate,
  nextBudgetPeriod,
  type BudgetPeriod,
} from '@nive/finance';

import { dueRecurring, type HouseholdLedger } from './household-ledger';
import { purchaseEstimate } from './household-purchases';

type PaymentDetails = { id: string; name: string; date: string };

export type HouseholdPendingPayment = PaymentDetails &
  ({ kind: 'purchase'; amountMinor?: string } | { kind: 'recurring'; month: string; amountMinor: string });

export function pendingHouseholdPayments(
  ledger: HouseholdLedger,
  months: readonly string[],
): HouseholdPendingPayment[] {
  const recurring = months.flatMap((month) =>
    dueRecurring(ledger, month).map(({ id, description, dayOfMonth, amountMinor }): HouseholdPendingPayment => ({
      kind: 'recurring',
      id,
      month,
      name: description,
      date: monthlyDueDate(month, dayOfMonth),
      amountMinor,
    })),
  );
  const purchases = (ledger.plannedPurchases ?? [])
    .filter(({ archived, expenseId }) => !archived && !expenseId)
    .map((purchase): HouseholdPendingPayment => ({
      kind: 'purchase',
      id: purchase.id,
      name: purchase.name,
      date: purchase.date,
      amountMinor: purchaseEstimate(purchase)?.toString(),
    }));

  return [...recurring, ...purchases];
}

function paymentsForPeriod(payments: HouseholdPendingPayment[], period: BudgetPeriod) {
  const items = payments
    .filter(({ date }) => date >= period.start && date <= period.end)
    .sort((left, right) => left.date.localeCompare(right.date) || left.id.localeCompare(right.id));
  let total = 0n;
  let withoutAmount = 0;

  for (const { amountMinor } of items) {
    if (amountMinor === undefined) {
      withoutAmount++;
    } else {
      total += BigInt(amountMinor);
    }
  }

  return { period, items, totalMinor: total.toString(), withoutAmount };
}

export function householdToPay(ledger: HouseholdLedger, date: string) {
  const current = budgetPeriodContaining('biweekly', date);
  const next = nextBudgetPeriod(current);
  const months = new Set([current.start.slice(0, 7), next.start.slice(0, 7)]);
  const payments = pendingHouseholdPayments(ledger, [...months]);

  return {
    current: paymentsForPeriod(payments, current),
    next: paymentsForPeriod(payments, next),
  };
}
