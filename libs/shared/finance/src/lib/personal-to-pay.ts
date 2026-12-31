import { budgetPeriodContaining, nextBudgetPeriod, type BudgetPeriod } from './budget-period';
import { debtTransfersInPeriod, effectiveDebtPlans } from './budgets';
import { approvedDebtPayments, debtDueDate, listDebts } from './debt-plans';
import type { Currency, Ledger } from './ledger';
import { shoppingListsView } from './shopping';

type DebtPayment = {
  accountId: string;
  kind: 'plan' | 'minimum' | 'payment';
  name: string;
  date: string;
  currency: Currency;
  amountMinor: string;
};

export function pendingDebtPayments(ledger: Ledger, months: readonly string[], today: string): DebtPayment[] {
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

    return debts.flatMap(({ accountId, accountName, profile, currency }): DebtPayment[] => {
      const planned = approved.get(accountId);
      const card = profile.subtype === 'credit_card';
      const minimum = BigInt(card ? profile.minimumPaymentMinor : profile.fixedPaymentMinor);
      const minimumKind = card ? 'minimum' : 'payment';
      const remaining = (planned ?? minimum) - (paid.get(accountId) ?? 0n);

      if (remaining <= 0n) {
        return [];
      }

      return [
        {
          accountId,
          kind: planned === undefined ? minimumKind : 'plan',
          name: accountName,
          date: debtDueDate(month, profile.paymentDay),
          currency,
          amountMinor: remaining.toString(),
        },
      ];
    });
  });
}

function paymentsForPeriod(payments: DebtPayment[], period: BudgetPeriod) {
  const items = payments
    .filter(({ date }) => date >= period.start && date <= period.end)
    .sort((left, right) => left.date.localeCompare(right.date) || left.accountId.localeCompare(right.accountId));
  const amounts = new Map<Currency, bigint>();

  for (const { currency, amountMinor } of items) {
    amounts.set(currency, (amounts.get(currency) ?? 0n) + BigInt(amountMinor));
  }

  return {
    period,
    items,
    totals: [...amounts]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([currency, amount]) => ({
        currency,
        totalMinor: amount.toString(),
      })),
    withoutAmount: 0,
  };
}

export function personalToPay(ledger: Ledger, today: string) {
  const current = budgetPeriodContaining('biweekly', today);
  const next = nextBudgetPeriod(current);
  const months = new Set([current.start.slice(0, 7), next.start.slice(0, 7)]);
  const payments = pendingDebtPayments(ledger, [...months], today);
  const shopping = shoppingListsView(ledger, today)
    .filter(({ archived, accountArchived, pendingItems }) => !archived && !accountArchived && pendingItems.length > 0)
    .map(({ id, name, currency, pendingItems, estimateMinor }) => ({
      id,
      kind: 'shopping' as const,
      name,
      currency,
      amountMinor: pendingItems.every((item) => item.estimateMinor !== undefined) ? estimateMinor : undefined,
    }));

  return {
    current: paymentsForPeriod(payments, current),
    next: paymentsForPeriod(payments, next),
    shopping,
  };
}
