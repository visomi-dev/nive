import {
  importDebtPaymentContext,
  reviewImportDebtPayments,
  type ImportReconciliationPlan,
  type ImportReconciliationRowOptions,
  type Ledger,
} from '@nive/finance';

import type { ReviewedImportAccount } from '../import-account/import-account';
import { formatLedgerMoney, ledgerCurrencyDisplay } from '../ledger-view';

import { invoiceDestinations } from './invoice-destinations';

export function reviewedImportPlan(
  requestId: string,
  reviewed: readonly ReviewedImportAccount[],
  rowOptions: ImportReconciliationRowOptions[],
  groupInvoices: boolean,
): { plan: ImportReconciliationPlan; accountIds: (string | null)[] } {
  if (groupInvoices) {
    return invoiceDestinations(requestId, reviewed, rowOptions);
  }

  return {
    accountIds: reviewed.map(({ accountId }) => accountId),
    plan: {
      version: 1,
      batch: { requestId, groups: reviewed.map(({ group }) => group) },
      rowOptions,
      rows: reviewed.flatMap(({ rows }, index) =>
        rows.map((entry) => ({ ...entry, position: { ...entry.position, group: index + 1 } })),
      ),
    },
  };
}

export function debtPaymentReview(
  ledger: Ledger,
  { plan, accountIds }: ReturnType<typeof reviewedImportPlan>,
  today: string,
  locale: string,
) {
  const context = importDebtPaymentContext(ledger, plan, accountIds, today);

  if (!context) {
    return undefined;
  }

  const review = reviewImportDebtPayments(context, plan, accountIds);

  if (!review.accounts.length) {
    return undefined;
  }

  const debts = new Set(context.accounts.filter(({ debt }) => debt).map(({ id }) => id));
  const currencyDisplay = ledgerCurrencyDisplay(
    ledger,
    review.accounts.map(({ currency }) => currency),
  );

  return {
    ...review,
    currencyDisplay,
    everyOpeningChanges: review.accounts.every(({ openingChanges }) => openingChanges),
    someOpeningChanges: review.accounts.some(({ openingChanges }) => openingChanges),
    accounts: review.accounts.map((account) => {
      const debt = debts.has(account.id);
      const negative = account.afterMinor.startsWith('-');
      const owed = debt && negative;
      const balanceKind = debt || negative ? 'neutral' : 'funds';
      const minor = owed ? account.afterMinor.slice(1) : account.afterMinor;

      return {
        ...account,
        balanceKind: owed ? ('owed' as const) : balanceKind,
        balance: formatLedgerMoney(minor, account.currency, locale, currencyDisplay).replace('-', '−'),
      };
    }),
  };
}
