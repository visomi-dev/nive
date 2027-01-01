import {
  changeMerchants,
  merchantWritesEnabled,
  requireMerchant,
  requireMerchantWrites,
  type MerchantChange,
  type MerchantExpense,
} from '@nive/finance';

import { parseHouseholdLedger, type HouseholdLedger } from './household-ledger';

export function changeHouseholdMerchants(ledger: HouseholdLedger, change: MerchantChange, id: string): HouseholdLedger {
  if (change.kind === 'merge') {
    const merchants = changeMerchants(ledger.merchants, change, id);
    const expenses = ledger.expenses.map((expense) =>
      expense.merchantId === change.merchantId ? { ...expense, merchantId: change.intoMerchantId } : expense,
    );

    return parseHouseholdLedger({ ...ledger, merchants, expenses });
  }

  if (change.kind !== 'link') {
    return parseHouseholdLedger({ ...ledger, merchants: changeMerchants(ledger.merchants, change, id) });
  }

  const byId = new Map(ledger.expenses.map((expense) => [expense.id, expense]));
  const links = new Map(change.links.map(({ expenseId, merchantId }) => [expenseId, merchantId]));

  for (const [expenseId, merchantId] of links) {
    const expense = byId.get(expenseId);

    if (!expense || expense.voided) {
      throw new Error('household_entry_unavailable');
    }

    if (merchantId) {
      requireMerchant(ledger.merchants, merchantId, true);
    }
  }

  const expenses = ledger.expenses.map((expense) => {
    const merchantId = links.get(expense.id);

    return merchantId === undefined || expense.merchantId === (merchantId ?? undefined)
      ? expense
      : { ...expense, merchantId: merchantId ?? undefined };
  });

  return expenses.every((entry, index) => entry === ledger.expenses[index])
    ? ledger
    : parseHouseholdLedger({ ...ledger, expenses });
}

export function householdMerchantExpenses(ledger: HouseholdLedger): MerchantExpense[] {
  return ledger.expenses.map(({ description, ...expense }) => ({
    ...expense,
    label: description,
    currency: ledger.currency,
  }));
}

export function requireHouseholdMerchantWrite(before: HouseholdLedger | undefined, after: HouseholdLedger) {
  if (merchantWritesEnabled) {
    return;
  }

  const fields = (ledger: HouseholdLedger | undefined) => [
    ledger?.merchants ?? [],
    ledger?.merchantRequests ?? [],
    ledger?.expenses.flatMap(({ id, merchantId }) => (merchantId ? [[id, merchantId]] : [])) ?? [],
  ];

  if (JSON.stringify(fields(before)) !== JSON.stringify(fields(after))) {
    requireMerchantWrites();
  }
}
