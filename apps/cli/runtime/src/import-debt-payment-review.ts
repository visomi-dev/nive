import { formatMoney, reviewImportDebtPayments, reviewLine } from '@nive/finance';

import type { RuntimeImportPlan } from './import-plan';

export function debtPaymentReviewLines(plan: RuntimeImportPlan): string[] {
  if (!plan.batch.paymentsInCurrentBalance || !plan.debtPaymentContext) {
    return [];
  }

  const review = reviewImportDebtPayments(
    plan.debtPaymentContext,
    plan,
    plan.accounts.map((account) => account?.id ?? null),
  );

  return [
    "These payments are already in today's balance",
    ...review.accounts.map(
      ({
        name,
        currency,
        beforeMinor,
        afterMinor,
        count,
        totalMinor,
        openingChanges,
        openingBeforeMinor,
        openingAfterMinor,
      }) => {
        const before = formatMoney(beforeMinor, currency);
        const after = formatMoney(afterMinor, currency);
        const total = formatMoney(totalMinor, currency);
        let opening = openingChanges ? 'Starting balance changes' : 'Starting balance stays the same';

        if (openingChanges && openingBeforeMinor !== undefined && openingAfterMinor !== undefined) {
          opening = `Starting balance ${currency} ${formatMoney(openingBeforeMinor, currency)} → ${currency} ${formatMoney(openingAfterMinor, currency)}`;
        }

        return `${reviewLine(name)} · Today before ${currency} ${before} · After these payments ${currency} ${after} · ${count} ${count === 1 ? 'payment' : 'payments'} totaling ${currency} ${total} · ${opening}`;
      },
    ),
    ...(review.accounts.length === 0 ? ["No selected payments qualify to keep today's balances."] : []),
    ...(review.future ? ['Future payments are imported as usual and affect balances on their dates.'] : []),
    ...(review.other ? ['Other rows are imported as usual and can change your balances.'] : []),
    ...(review.currentMonth ? ['Payments dated this month count toward this month’s payment progress.'] : []),
    ...(review.accounts.length ? ['Editing or voiding these payments later changes your balances.'] : []),
  ];
}
