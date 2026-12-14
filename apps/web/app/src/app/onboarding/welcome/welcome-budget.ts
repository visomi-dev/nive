import { applyChangePlan, budgetLinePeriod, changePlanDigest, type ChangePlan, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import type { LedgerStore } from '../../finance/personal/ledger-store';
import { formatLedgerDate } from '../../finance/personal/ledger-view';
import { isEmptyOnboardingLedger } from '../welcome-entry';

import type { WelcomeCheckpoint } from './welcome-checkpoint';

const accountName = $localize`:@@guidedAccountName:Main account`;
const category = $localize`:@@guidedBudgetCategory:Monthly spending`;

export function welcomeBudgetScope(locale: string, today: string, ledger?: Ledger | null, saveId?: string): string {
  const reference = ledger?.history?.find(({ requestId }) => requestId === saveId)?.results[0];
  const accountId = reference && 'accountId' in reference ? reference.accountId : undefined;
  const account = ledger?.accounts.find(({ id }) => id === accountId)?.name ?? accountName;
  const budget = ledger?.budgets.find((line) => line.accountId === accountId);
  const spending = budget?.category ?? category;
  const savedMonth = budget && budgetLinePeriod(budget).start.slice(0, 7);
  const month =
    savedMonth && savedMonth !== today.slice(0, 7)
      ? formatLedgerDate(savedMonth, locale, true)
      : $localize`:@@guidedThisMonth:This month only`;

  return $localize`:@@guidedBudgetScope:${month}:month: · ${account}:account: (MXN, starts at zero) · ${spending}:category:.`;
}

export function hasWelcomeSave(ledger: Ledger | null, saveId: string): boolean {
  return ledger?.history?.some(({ requestId }) => requestId === saveId) ?? false;
}

export async function saveWelcomeBudget(
  store: LedgerStore,
  draft: WelcomeCheckpoint,
  today: string,
  authorize: () => boolean,
): Promise<void> {
  const current = store.guardReady();
  const { ledger, revision } = await store.runtimeSnapshot();

  if (hasWelcomeSave(ledger, draft.saveId)) {
    return;
  }

  // The latest revision must still be empty, including when another tab is setting up.
  if (!isEmptyOnboardingLedger(ledger)) {
    throw new VaultError('revision-conflict');
  }

  const accountId = crypto.randomUUID();
  const plan: ChangePlan = {
    requestId: draft.saveId,
    operations: [
      { kind: 'add_account', accountId, account: { name: accountName, currency: 'MXN', openingMinor: '0' } },
      {
        kind: 'set_budget',
        budget: {
          accountId,
          category,
          month: today.slice(0, 7),
          limitMinor: `${draft.limit}00`,
          basisMonths: [],
        },
      },
    ],
  };
  const digest = await changePlanDigest(plan);
  const result = await applyChangePlan(ledger, plan, digest, () => crypto.randomUUID(), today);

  await store.update(
    () => result.ledger,
    () => current() && authorize(),
    revision,
  );
}
