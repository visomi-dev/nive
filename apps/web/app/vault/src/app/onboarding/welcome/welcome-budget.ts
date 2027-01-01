import {
  defaultCurrency,
  budgetLinePeriod,
  budgetPeriodContaining,
  distinctLedgerLabel,
  type BudgetPeriodKind,
  type Ledger,
} from '@nive/finance';

import type { LedgerStore } from '../../finance/personal/ledger-store';
import { formatLedgerDate } from '../../finance/personal/ledger-view';

import type { WelcomeCheckpoint } from './welcome-checkpoint';
import { saveWelcomePlan, welcomeSaveReceipt } from './welcome-save';

export const budgetAccountName = $localize`:@@guidedAccountName:Main account`;
export const budgetCategory = $localize`:@@guidedBudgetCategory:My spending`;

const currentScope: Record<BudgetPeriodKind, string> = {
  weekly: $localize`:@@guidedThisMonthWeekly:This week only`,
  biweekly: $localize`:@@guidedThisMonthBiweekly:This half-month only`,
  monthly: $localize`:@@guidedThisMonth:This month only`,
};

function budgetWindow(
  locale: string,
  today: string,
  kind: BudgetPeriodKind,
  saved?: ReturnType<typeof budgetLinePeriod>,
): string {
  if (!saved || (today >= saved.start && today <= saved.end)) {
    return currentScope[saved?.kind ?? kind];
  }

  if (saved.kind === 'monthly') {
    return formatLedgerDate(saved.start.slice(0, 7), locale, true);
  }

  return `${formatLedgerDate(saved.start, locale)} – ${formatLedgerDate(saved.end, locale)}`;
}

export function welcomeBudgetScope(
  locale: string,
  today: string,
  ledger?: Ledger | null,
  saveId?: string,
  kind: BudgetPeriodKind = 'monthly',
): string {
  const reference = welcomeSaveReceipt(ledger, saveId)?.results[0];
  const accountId = reference && 'accountId' in reference ? reference.accountId : undefined;
  const account = ledger?.accounts.find(({ id }) => id === accountId)?.name ?? budgetAccountName;
  const budget = ledger?.budgets.find((line) => line.accountId === accountId);
  const spending = budget?.category ?? budgetCategory;
  const saved = budget && budgetLinePeriod(budget);
  const period = budgetWindow(locale, today, kind, saved);

  return $localize`:@@guidedBudgetScope:${period}:month: · ${account}:account: (MXN, starts at zero) · ${spending}:category:.`;
}

export function saveWelcomeBudget(
  store: LedgerStore,
  draft: WelcomeCheckpoint,
  today: string,
  authorize: () => boolean,
  limitMinor = `${draft.limit}00`,
): Promise<void> {
  return saveWelcomePlan(
    store,
    draft.saveId,
    today,
    (ledger) => {
      const accountId = draft.saveId;
      const name = distinctLedgerLabel(ledger.accounts, { id: accountId, name: budgetAccountName });

      return [
        { kind: 'add_account', accountId, account: { name, currency: defaultCurrency, openingMinor: '0' } },
        {
          kind: 'set_budget',
          budget: {
            accountId,
            category: budgetCategory,
            ...(draft.period === 'monthly'
              ? { month: today.slice(0, 7) }
              : { periodKind: draft.period, periodStart: budgetPeriodContaining(draft.period, today).start }),
            limitMinor,
            basisMonths: [],
          },
        },
      ];
    },
    { authorize },
  );
}

/** The signup writes an account and its first budget in a single receipt. */
export function welcomeSignupAccount(ledger: Ledger) {
  const accounts = ledger.accounts.filter(({ id }) =>
    ledger.history?.some(
      ({ requestId, results }) =>
        requestId === id &&
        results.length === 2 &&
        results.every((result) => 'accountId' in result && result.accountId === id),
    ),
  );

  return accounts.length === 1 ? accounts[0] : undefined;
}

export function welcomeExpenseDefaults(ledger: Ledger, account = welcomeSignupAccount(ledger)) {
  if (!account || account.archived) {
    return undefined;
  }

  const categories = new Set(
    ledger.budgets
      .filter(
        ({ accountId, category }) =>
          accountId === account.id && [budgetCategory, 'My spending', 'Mis gastos'].includes(category),
      )
      .map(({ category }) => category),
  );

  return categories.size === 1
    ? { accountId: account.id, accountName: account.name, category: [...categories][0], currency: account.currency }
    : undefined;
}
