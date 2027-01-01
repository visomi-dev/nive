import {
  defaultCurrency,
  isSavingsDestination,
  parseMoney,
  positiveMinor,
  type ChangePlan,
  type Ledger,
} from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import type { LedgerStore } from '../../finance/personal/ledger-store';
import { formatLedgerDate } from '../../finance/personal/ledger-view';

import type { WelcomeCheckpoint } from './welcome-checkpoint';
import { saveWelcomePlan, welcomeSaveReceipt } from './welcome-save';

export const savingsAccountName = $localize`:@@guidedSavingsAccount:Savings`;
export const savingsGoalName = $localize`:@@guidedSavingsGoalName:My savings goal`;
export const presetSavingsAmount = '6000.00';

export type SavingsReview = {
  startDate: string;
  targetDate: string;
  targetMinor: string;
  accountId: string | undefined;
};

export function reviewWelcomeSavings(
  startDate: string,
  targetMinor: string,
  horizon: WelcomeCheckpoint['horizon'],
  ledger: Ledger | null,
): SavingsReview {
  return {
    startDate,
    targetMinor,
    targetDate: savingsTargetDate(startDate, horizon),
    accountId: savingsDestination(ledger)?.id,
  };
}

export function savingsTargetDate(startDate: string, horizon: WelcomeCheckpoint['horizon']): string {
  const date = new Date(`${startDate}T00:00:00Z`);
  const day = date.getUTCDate();

  // Day zero of the following month is the last day of the target month.
  date.setUTCMonth(date.getUTCMonth() + Number(horizon) + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));

  return date.toISOString().slice(0, 10);
}

export function savingsTargetMinor(value: string): string | null {
  try {
    return positiveMinor.parse(parseMoney(value.trim(), 'MXN'));
  } catch {
    return null;
  }
}

export function savingsDestination(ledger: Ledger | null) {
  return ledger?.accounts.find(
    (account) => !account.archived && account.currency === 'MXN' && isSavingsDestination(account.profile),
  );
}

export function welcomeSavingsScope(
  locale: string,
  today: string,
  draft: WelcomeCheckpoint | null,
  ledger: Ledger | null,
): string {
  const receipt = welcomeSaveReceipt(ledger, draft?.saveId);
  const goalRef = receipt?.results.find((reference) => 'goalId' in reference);
  const goal = ledger?.goals?.find(({ id }) => id === goalRef?.goalId);

  if (ledger && goal && receipt) {
    const account = ledger.accounts.find(({ id }) => id === goal.accountId);
    const starter = receipt.results.some((ref) => 'accountId' in ref && ref.accountId === goal.accountId);

    return savingsScopeCopy(locale, account?.name ?? savingsAccountName, goal.targetDate, starter);
  }

  const account = savingsDestination(ledger);
  const targetDate = savingsTargetDate(today, draft?.horizon ?? '6');

  return savingsScopeCopy(locale, account?.name ?? savingsAccountName, targetDate, !account);
}

function savingsScopeCopy(locale: string, name: string, targetDate: string, starter: boolean): string {
  const date = formatLedgerDate(targetDate, locale);

  if (starter) {
    return $localize`:@@guidedSavingsStarterScope:${name}:account: (MXN, starts at zero) · Target date ${date}:date:.`;
  }

  return $localize`:@@guidedSavingsExistingScope:${name}:account: (MXN) · Target date ${date}:date:.`;
}

export function saveWelcomeSavings(
  store: LedgerStore,
  saveId: string,
  review: SavingsReview,
  authorize: () => boolean,
): Promise<void> {
  return saveWelcomePlan(
    store,
    saveId,
    review.startDate,
    (ledger) => {
      const destination = savingsDestination(ledger);

      if (destination?.id !== review.accountId) {
        throw new VaultError('revision-conflict');
      }

      const accountId = destination?.id ?? crypto.randomUUID();
      const operations: ChangePlan['operations'] = [];

      if (!destination) {
        operations.push({
          kind: 'add_account',
          accountId,
          account: {
            name: savingsAccountName,
            currency: defaultCurrency,
            openingMinor: '0',
            profile: { kind: 'savings' },
          },
        });
      }

      operations.push({
        kind: 'add_goal',
        goalId: crypto.randomUUID(),
        goal: {
          accountId,
          name: savingsGoalName,
          currency: defaultCurrency,
          targetMinor: review.targetMinor,
          startDate: review.startDate,
          targetDate: review.targetDate,
        },
      });

      return operations;
    },
    { authorize },
  );
}
