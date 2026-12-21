import { z } from 'zod';

import { pendingCfdiInvoice } from './cfdi-evidence';
import type { ImportReconciliationRow } from './import-reconciliation';
import type { ImportRow } from './imports';
import { ledgerAccount, postMovement, type Ledger } from './ledger';

export const cfdiSettlementReasons = ['cfdi_pending', 'cfdi_payment', 'cfdi_payment_unmatched'] as const;

const reference = (row: ImportRow) => z.uuid().safeParse(row.source.reference?.toLowerCase()).data;

function pendingInvoice(row: ImportRow, accountId: string) {
  return pendingCfdiInvoice.safeParse({
    uuid: reference(row),
    accountId,
    kind: row.kind,
    date: row.date,
    currency: row.currency,
    amountMinor: row.amountMinor,
    note: row.note,
    category: row.category,
    source: row.source,
    payments: [],
  }).data;
}

export function cfdiSettlementIssue(row: ImportRow, currency: string) {
  if (
    row.needsReview ||
    row.source.format !== 'cfdi' ||
    row.transfer ||
    !reference(row) ||
    !row.date ||
    !row.amountMinor ||
    !row.currency ||
    (row.cfdi?.type === 'pending' ? !row.kind || row.kind === 'transfer' : !row.cfdi?.invoice || !row.source.row)
  ) {
    return 'incomplete' as const;
  }

  return row.currency === currency ? undefined : ('currency_mismatch' as const);
}

export function pendingInvoiceRecorded(ledger: Ledger, row: ImportRow): boolean {
  return ledger.pendingCfdi?.some(({ uuid }) => uuid === reference(row)) ?? false;
}

function invoiceAlreadyRecorded(ledger: Ledger, row: ImportRow) {
  const uuid = reference(row);

  return (
    pendingInvoiceRecorded(ledger, row) ||
    ledger.movements.some(({ sources }) =>
      sources?.some((source) => source.format === 'cfdi' && source.reference?.toLowerCase() === uuid),
    )
  );
}

function paymentAlreadyRecorded(ledger: Ledger, row: ImportRow) {
  return ledger.pendingCfdi?.some(({ payments }) =>
    payments.some((payment) => payment.uuid === reference(row) && payment.row === row.source.row),
  );
}

function matchesPayment(invoice: Pick<ImportRow, 'date' | 'currency' | 'amountMinor'>, row: ImportRow) {
  return Boolean(
    invoice.currency === row.currency &&
    invoice.date &&
    row.date &&
    invoice.date <= row.date &&
    invoice.amountMinor &&
    row.amountMinor &&
    BigInt(row.amountMinor) <= BigInt(invoice.amountMinor),
  );
}

function canSettleInvoice(invoice: z.infer<typeof pendingCfdiInvoice>, row: ImportRow, accountId: string) {
  if (
    !row.amountMinor ||
    row.cfdi?.type !== 'payment' ||
    invoice.uuid !== row.cfdi.invoice?.toLowerCase() ||
    invoice.accountId !== accountId ||
    !matchesPayment(invoice, row)
  ) {
    return false;
  }

  const paid = invoice.payments.reduce((sum, payment) => sum + BigInt(payment.amountMinor), 0n);

  return paid + BigInt(row.amountMinor) <= BigInt(invoice.amountMinor);
}

type SettlementContext = {
  row: ImportRow;
  account: string | number;
  currency?: string;
  recordedOutcome?: ImportReconciliationRow['recordedOutcome'];
};

export function classifyCfdiSettlement(
  ledger: Ledger,
  { row, account, currency }: SettlementContext,
  contexts: readonly SettlementContext[],
): Pick<ImportReconciliationRow, 'reason' | 'allowedChoices'> {
  const issue = currency ? cfdiSettlementIssue(row, currency) : 'account_unavailable';

  if (issue) {
    return { reason: issue, allowedChoices: ['skip'] };
  }

  if (row.cfdi?.type === 'pending') {
    return invoiceAlreadyRecorded(ledger, row)
      ? { reason: 'recorded_cfdi_reference', allowedChoices: ['skip'] }
      : { reason: 'cfdi_pending', allowedChoices: ['post', 'skip'] };
  }

  if (paymentAlreadyRecorded(ledger, row)) {
    return { reason: 'recorded_cfdi_reference', allowedChoices: ['skip'] };
  }

  const related = row.cfdi?.invoice?.toLowerCase();
  const hasProposedInvoice = contexts.some(
    ({ account: destination, row: invoice, recordedOutcome }) =>
      destination === account &&
      !recordedOutcome &&
      invoice.cfdi?.type === 'pending' &&
      reference(invoice) === related &&
      !invoice.needsReview &&
      Boolean(invoice.kind) &&
      matchesPayment(invoice, row) &&
      !invoiceAlreadyRecorded(ledger, invoice),
  );
  const hasSavedInvoice = ledger.pendingCfdi?.some((invoice) => canSettleInvoice(invoice, row, String(account)));

  return hasProposedInvoice || hasSavedInvoice
    ? { reason: 'cfdi_payment', allowedChoices: ['post', 'skip'] }
    : { reason: 'cfdi_payment_unmatched', allowedChoices: ['skip'] };
}

export function recordPendingInvoice(ledger: Ledger, row: ImportRow, accountId: string): Ledger {
  const invoice = pendingInvoice(row, accountId);

  if (
    !invoice ||
    cfdiSettlementIssue(row, ledgerAccount(ledger, accountId).currency) ||
    invoiceAlreadyRecorded(ledger, row)
  ) {
    throw new Error('import_decision_invalid');
  }

  return { ...ledger, pendingCfdi: [...(ledger.pendingCfdi ?? []), invoice] };
}

export function postCfdiPayment(ledger: Ledger, row: ImportRow, accountId: string, movementId: string): Ledger {
  const uuid = reference(row);
  const invoices = ledger.pendingCfdi ?? [];
  const invoice = invoices.find((candidate) => canSettleInvoice(candidate, row, accountId));

  if (
    !uuid ||
    !row.source.row ||
    !row.date ||
    !row.amountMinor ||
    !invoice ||
    cfdiSettlementIssue(row, ledgerAccount(ledger, accountId).currency) ||
    paymentAlreadyRecorded(ledger, row)
  ) {
    throw new Error('import_decision_invalid');
  }

  const next = postMovement(
    ledger,
    movementId,
    {
      kind: invoice.kind,
      accountId,
      amountMinor: row.amountMinor,
      date: row.date,
      note: invoice.note,
    },
    invoice.category ?? undefined,
  );
  const payment = { uuid, row: row.source.row, amountMinor: row.amountMinor, movementId };

  return {
    ...next,
    movements: next.movements.map((entry) =>
      entry.id === movementId ? { ...entry, sources: [invoice.source, row.source] } : entry,
    ),
    pendingCfdi: invoices.map((entry) =>
      entry === invoice ? { ...entry, payments: [...entry.payments, payment] } : entry,
    ),
  };
}
