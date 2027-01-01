import { requireExpenseItemsFit } from '@nive/finance';

import type { HouseholdChange } from './household-ledger';
import { householdExpenseFields, type HouseholdExpense } from './household-ledger-schema';

export function editedAccountId(accountId: string | null | undefined, current: string | undefined) {
  if (accountId === undefined) {
    return current ? { accountId: current } : {};
  }

  return { accountId: accountId ?? undefined };
}

export function editHouseholdExpense(
  current: HouseholdExpense,
  {
    account,
    accountId,
    group,
    items,
    merchantId,
    ...fields
  }: Extract<HouseholdChange, { kind: 'edit-expense' }>['value'],
): HouseholdExpense {
  if (account && accountId) {
    throw new Error('household_account_conflict');
  }

  if (current.recurringId && current.date.slice(0, 7) !== fields.date.slice(0, 7)) {
    throw new Error('household_recurring_month');
  }

  const updated = householdExpenseFields.parse({
    ...current,
    ...fields,
    ...(items !== undefined && { items: items ?? undefined }),
    ...(merchantId !== undefined && { merchantId: merchantId ?? undefined }),
    ...(group !== undefined && { group: group ?? undefined }),
    ...(account !== undefined && { account: account ?? undefined }),
    ...(accountId && { account: undefined }),
    ...editedAccountId(accountId, current.accountId),
  });

  requireExpenseItemsFit(updated);

  return updated;
}
