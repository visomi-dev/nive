import { budgetLinePeriod, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import type { LedgerStore } from '../../finance/personal/ledger-store';
import { formatLedgerDate } from '../../finance/personal/ledger-view';
import { isEmptyOnboardingLedger } from '../welcome-entry';

import type { WelcomeCheckpoint } from './welcome-checkpoint';
import { saveWelcomePlan, welcomeSaveReceipt } from './welcome-save';

export const budgetAccountName = $localize`:@@guidedAccountName:Main account`;
export const budgetCategory = $localize`:@@guidedBudgetCategory:Monthly spending`;

export function welcomeBudgetScope(locale: string, today: string, ledger?: Ledger | null, saveId?: string): string {
  const reference = welcomeSaveReceipt(ledger, saveId)?.results[0];
  const accountId = reference && 'accountId' in reference ? reference.accountId : undefined;
  const account = ledger?.accounts.find(({ id }) => id === accountId)?.name ?? budgetAccountName;
  const budget = ledger?.budgets.find((line) => line.accountId === accountId);
  const spending = budget?.category ?? budgetCategory;
  const savedMonth = budget && budgetLinePeriod(budget).start.slice(0, 7);
  const month =
    savedMonth && savedMonth !== today.slice(0, 7)
      ? formatLedgerDate(savedMonth, locale, true)
      : $localize`:@@guidedThisMonth:This month only`;

  return $localize`:@@guidedBudgetScope:${month}:month: · ${account}:account: (MXN, starts at zero) · ${spending}:category:.`;
}

export function saveWelcomeBudget(
  store: LedgerStore,
  draft: WelcomeCheckpoint,
  today: string,
  authorize: () => boolean,
): Promise<void> {
  return saveWelcomePlan(
    store,
    draft.saveId,
    today,
    (ledger) => {
      if (!isEmptyOnboardingLedger(ledger)) {
        throw new VaultError('revision-conflict');
      }

      const accountId = crypto.randomUUID();

      return [
        { kind: 'add_account', accountId, account: { name: budgetAccountName, currency: 'MXN', openingMinor: '0' } },
        {
          kind: 'set_budget',
          budget: {
            accountId,
            category: budgetCategory,
            month: today.slice(0, 7),
            limitMinor: `${draft.limit}00`,
            basisMonths: [],
          },
        },
      ];
    },
    authorize,
  );
}
