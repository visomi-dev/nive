import { accountProfile, isSavingsDestination, type AccountProfile } from './accounts';
import { localCalendarDate } from './budget-period';
import { canonicalFinanceInput } from './digest';
import { ledgerAccount, requireActiveAccount, type Ledger } from './ledger';

export function setAccountProfile(
  ledger: Ledger,
  id: string,
  profile: AccountProfile | null,
  today = localCalendarDate(),
): Ledger {
  const account = ledgerAccount(ledger, id);

  requireActiveAccount(account);

  if (
    !isSavingsDestination(profile) &&
    (ledger.goals?.some((goal) => goal.accountId === id) || ledger.valuations?.some((value) => value.accountId === id))
  ) {
    throw new Error('savings_profile_in_use');
  }

  const { profile: _previous, ...base } = account;
  const updated = profile === null ? base : { ...base, profile: accountProfile.parse(profile) };
  const currentMonth = today.slice(0, 7);
  const plans = (ledger.debtPlans ?? [])
    .filter((plan) => plan.currency === account.currency)
    .sort((left, right) => right.startMonth.localeCompare(left.startMonth));
  const relevant = [
    ...plans.filter(({ startMonth }) => startMonth > currentMonth),
    plans.find(({ startMonth }) => startMonth <= currentMonth),
  ];

  if (
    canonicalFinanceInput(account.profile ?? null) !== canonicalFinanceInput(profile) &&
    relevant.some((plan) => plan && 'debts' in plan && plan.debts.some(({ accountId }) => accountId === id))
  ) {
    throw new Error('debt_profile_in_use');
  }

  return { ...ledger, accounts: ledger.accounts.map((entry) => (entry.id === id ? updated : entry)) };
}
