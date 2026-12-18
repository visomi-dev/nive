import { parseMoney, positiveMinor, type AccountProfile, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { accountTypeLabel } from '../../finance/personal/accounts/account-profile-fields';
import type { LedgerStore } from '../../finance/personal/ledger-store';
import { isEmptyOnboardingLedger } from '../welcome-entry';

import type { WelcomeCheckpoint } from './welcome-checkpoint';
import { saveWelcomePlan, welcomeSaveReceipt } from './welcome-save';

export type DebtProfile = Extract<AccountProfile, { kind: 'debt' }>;
export type WelcomeDebtAccount = { name: string; currency: 'MXN'; openingMinor: string; profile: DebtProfile };

export function debtOwedMinor(raw: string): string | null {
  try {
    return positiveMinor.parse(parseMoney(raw.trim(), 'MXN'));
  } catch {
    return null;
  }
}

export function welcomeDebtAccount(
  profile: AccountProfile | null | undefined,
  subtype: DebtProfile['subtype'],
  owedMinor: string,
): WelcomeDebtAccount | null {
  if (profile?.kind !== 'debt' || profile.subtype !== subtype || !positiveMinor.safeParse(owedMinor).success) {
    return null;
  }

  return { name: accountTypeLabel(subtype), currency: 'MXN', openingMinor: `-${owedMinor}`, profile };
}

export function saveWelcomeDebt(
  store: LedgerStore,
  draft: WelcomeCheckpoint,
  account: WelcomeDebtAccount,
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

      return [{ kind: 'add_account', accountId: crypto.randomUUID(), account }];
    },
    authorize,
  );
}

export function savedWelcomeDebt(ledger: Ledger | null, draft: WelcomeCheckpoint | null) {
  if (!ledger || draft?.goal !== 'debt') {
    return undefined;
  }

  const requestId = draft.method === 'agent' ? draft.agent?.requestId : draft.saveId;
  const reference = welcomeSaveReceipt(ledger, requestId)?.results.find((item) => 'accountId' in item);
  const account = ledger.accounts.find(({ id }) => id === reference?.accountId);

  return account?.profile?.kind === 'debt' &&
    account.profile.subtype === draft.debtType &&
    account.currency === 'MXN' &&
    !account.archived &&
    BigInt(account.openingMinor) < 0n
    ? account
    : undefined;
}
