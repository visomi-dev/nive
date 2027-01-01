import { formatMoney, reviewLine } from '@nive/finance';

import { financeFailure } from './finance-errors';
import type { BatchInvoice } from './invoice-batch';
import type { InvoiceBatchReview, InvoiceCandidate, InvoiceProposal } from './invoice-batch-match';
import { invoiceBatchCopy } from './invoice-batch-review-copy';

export const leaveInvoice = 'leave';

export function invoiceReviewLines({ path, counts, period, totals }: InvoiceBatchReview) {
  const copy = invoiceBatchCopy();

  return [
    copy.review,
    `${copy.source}: ${reviewLine(path)}`,
    `${copy.period}: ${period ? `${period.first} – ${period.last}` : copy.noDates}`,
    ...totals.map(
      ({ currency, expenseMinor, incomeMinor }) =>
        `${currency} · ${copy.expense} ${formatMoney(expenseMinor, currency)} · ${copy.income} ${formatMoney(incomeMinor, currency)}`,
    ),
    ...Object.entries(copy.counts).map(([key, label]) => `${label}: ${counts[key as keyof typeof counts]}`),
    ...(counts.unknownCancellation ? [copy.cancelledUnknown] : []),
    copy.notice,
  ];
}

export function invoiceReviewFields(proposals: readonly InvoiceProposal[]) {
  const copy = invoiceBatchCopy();

  return proposals.map(({ invoice, candidates }, index) => {
    const { currency, amountMinor, note } = invoice.row;
    const amount = currency && amountMinor ? `${currency} ${formatMoney(amountMinor, currency)}` : '';
    const label = [invoice.date, amount, reviewLine(invoice.fileName.slice(0, 180)), note && reviewLine(note)]
      .filter(Boolean)
      .join(' · ');

    return {
      key: `invoice_${index + 1}`,
      label,
      choices: [
        ...candidates.map((target) => ({
          value: target.id,
          label: [
            reviewLine(target.accountName),
            target.date,
            currency && `${currency} ${formatMoney(target.amountMinor, currency)}`,
            target.note && reviewLine(target.note),
            target.hasInvoice && copy.alreadyHasInvoice,
          ]
            .filter(Boolean)
            .join(' · '),
        })),
        { value: leaveInvoice, label: copy.leave },
      ],
    };
  });
}

export type InvoiceLink = { invoice: BatchInvoice; target: InvoiceCandidate };

export function selectInvoiceLinks(proposals: readonly InvoiceProposal[], answers: Record<string, unknown>) {
  const links: InvoiceLink[] = [];
  const targets = new Set<string>();

  if (Object.keys(answers).length !== proposals.length) {
    throw new Error('import_decision_required');
  }

  for (const [index, { invoice, candidates }] of proposals.entries()) {
    const value = answers[`invoice_${index + 1}`];

    if (value === leaveInvoice) {
      continue;
    }

    const target = candidates.find(({ id }) => id === value);

    if (!target) {
      throw new Error('import_decision_invalid');
    }

    if (targets.has(target.id)) {
      throw new Error('sat_expense_chosen_twice');
    }

    targets.add(target.id);
    links.push({ invoice, target });
  }

  return links;
}

export function invoiceBatchFailure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  const messages = invoiceBatchCopy().errors;

  if (Object.hasOwn(messages, code)) {
    return { error: code, message: messages[code as keyof typeof messages] };
  }

  return financeFailure(error);
}
