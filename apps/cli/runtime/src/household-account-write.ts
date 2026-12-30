import { canonicalFinanceInput } from '@nive/finance';
import type { HouseholdAccount, HouseholdAccountChange, HouseholdLedger } from '@nive/household';

import type { HouseholdOperation } from './household-protocol';

type AccountOperation = Extract<HouseholdOperation, { kind: 'add-account' | 'rename-account' | 'archive-account' }>;

export function resolveHouseholdAccount(
  ledger: HouseholdLedger,
  operation: AccountOperation,
  today: string,
): { id: string; account?: HouseholdAccount; reviewed: true; change?: HouseholdAccountChange } {
  const id = operation.kind === 'add-account' ? operation.value.id : operation.id;
  const account = ledger.accounts?.find((row) => row.id === id);
  const review = { id, account, reviewed: true as const };

  if (operation.kind === 'add-account') {
    const { name, openingMinor = '0', openingDate = account?.openingDate ?? today } = operation.value;
    const value = { id, name, openingMinor, openingDate };

    if (account) {
      const { archived: _archived, ...previous } = account;

      if (canonicalFinanceInput(previous) !== canonicalFinanceInput(value)) {
        throw new Error('household_account_id_conflict');
      }

      return review;
    }

    return { ...review, change: { kind: 'add-account', value } };
  }

  if (!account) {
    throw new Error('household_account_unavailable');
  }

  if (operation.kind === 'archive-account') {
    return account.archived ? review : { ...review, change: operation };
  }

  if (account.name === operation.name) {
    return review;
  }

  const { archived: _archived, ...value } = account;

  return { ...review, change: { kind: 'edit-account', value: { ...value, name: operation.name } } };
}
