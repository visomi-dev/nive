import { personalMerchantExpenses, type Ledger } from '@nive/finance';
import { householdMerchantExpenses, type HouseholdLedger } from '@nive/household';

import type { MerchantDirectory } from './merchant-view';

export function personalMerchantDirectory(ledger: Ledger): MerchantDirectory {
  return {
    merchants: ledger.merchants ?? [],
    expenses: personalMerchantExpenses(ledger),
    currencies: [...new Set(ledger.accounts.map(({ currency }) => currency))],
  };
}

export function householdMerchantDirectory(ledger: HouseholdLedger): MerchantDirectory {
  return {
    merchants: ledger.merchants ?? [],
    expenses: householdMerchantExpenses(ledger),
    currencies: [ledger.currency],
  };
}
