import { z } from 'zod';

import { pendingCfdiInvoice } from './cfdi-evidence';
import type { FinalizedImportReconciliationPlan, ImportReconciliationRow } from './import-reconciliation';
import { attachImportSource, type ImportRow } from './imports';
import { ledgerAccount, ledgerMovement, postMovement, type Ledger } from './ledger';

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

type Invoice = z.infer<typeof pendingCfdiInvoice>;

function activePaid(ledger: Ledger, invoice: Invoice) {
  return invoice.payments.reduce((sum, { movementId, amountMinor }) => {
    const movement = ledger.movements.find(({ id }) => id === movementId);

    return movement && !movement.voided ? sum + BigInt(amountMinor) : sum;
  }, 0n);
}

function canSettleInvoice(ledger: Ledger, invoice: Invoice, row: ImportRow, accountId: string) {
  if (
    !row.amountMinor ||
    row.cfdi?.type !== 'payment' ||
    invoice.uuid !== row.cfdi.invoice?.toLowerCase() ||
    invoice.accountId !== accountId ||
    !matchesPayment(invoice, row)
  ) {
    return false;
  }

  return activePaid(ledger, invoice) + BigInt(row.amountMinor) <= BigInt(invoice.amountMinor);
}

type SettlementContext = {
  row: ImportRow;
  account: string | number;
  currency?: string;
  recordedOutcome?: ImportReconciliationRow['recordedOutcome'];
};

export function classifyCfdiSettlement(
  ledger: Ledger,
  context: SettlementContext,
  contexts: readonly SettlementContext[],
): (Pick<ImportReconciliationRow, 'reason' | 'allowedChoices'> & { candidateIds?: string[] }) | undefined {
  const { row, account, currency, recordedOutcome } = context;

  if (recordedOutcome) {
    return;
  }

  if (row.source.format === 'cfdi' && row.cfdiNeedsOwnerRfc && row.needsReview) {
    return { reason: 'cfdi_owner_rfc_required', allowedChoices: ['skip'] };
  }

  if (!row.cfdi) {
    return;
  }

  const issue = currency && cfdiSettlementIssue(row, currency);

  if (!currency) {
    return { reason: 'account_unavailable', allowedChoices: ['skip'] };
  }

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

  return classifyPayment(ledger, row, account, currency, contexts);
}

function classifyPayment(
  ledger: Ledger,
  row: ImportRow,
  account: string | number,
  currency: string,
  contexts: readonly SettlementContext[],
): NonNullable<ReturnType<typeof classifyCfdiSettlement>> {
  const proposedInvoice = findProposedInvoice(ledger, row, account, currency, contexts);
  const savedInvoice = ledger.pendingCfdi?.find((invoice) => canSettleInvoice(ledger, invoice, row, String(account)));

  if (!savedInvoice && !proposedInvoice) {
    return { reason: 'cfdi_payment_unmatched', allowedChoices: ['skip'] };
  }

  const kind = savedInvoice?.kind ?? proposedInvoice?.row.kind;
  const candidateIds = ledger.movements
    .filter((entry) => paymentMatchesMovement(entry, row, account, kind))
    .map(({ id }) => id);

  return {
    reason: 'cfdi_payment',
    allowedChoices: candidateIds.length ? ['post', 'skip', 'link'] : ['post', 'skip'],
    candidateIds,
  };
}

function findProposedInvoice(
  ledger: Ledger,
  row: ImportRow,
  account: string | number,
  currency: string,
  contexts: readonly SettlementContext[],
) {
  const related = row.cfdi?.type === 'payment' && row.cfdi.invoice?.toLowerCase();

  return contexts.find(
    ({ account: destination, row: invoice, recordedOutcome }) =>
      destination === account &&
      !recordedOutcome &&
      invoice.cfdi?.type === 'pending' &&
      reference(invoice) === related &&
      !invoice.cfdiNeedsOwnerRfc &&
      !cfdiSettlementIssue(invoice, currency) &&
      matchesPayment(invoice, row) &&
      !invoiceAlreadyRecorded(ledger, invoice),
  );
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

function paymentMatchesMovement(
  { movement, voided, sources }: Ledger['movements'][number],
  row: ImportRow,
  account: string | number,
  kind: ImportRow['kind'] | undefined,
) {
  return (
    !voided &&
    movement.accountId === account &&
    movement.kind === kind &&
    movement.amountMinor === row.amountMinor &&
    movement.date === row.date &&
    !sources?.some((source) => source.format === 'cfdi') &&
    (sources?.length ?? 0) <= 30
  );
}

function selectedCfdiRows({ batch, rows }: FinalizedImportReconciliationPlan) {
  return rows.flatMap(({ position: { group, row }, decision }) => {
    const source = batch.groups[group - 1];
    const input = source.rows[row - 1];
    const account = source.account && 'id' in source.account ? source.account.id : group;

    return input.cfdi && decision && decision.action !== 'skip' ? [{ input, account }] : [];
  });
}

function selectedInvoices(ledger: Ledger, selected: ReturnType<typeof selectedCfdiRows>) {
  const invoices = new Map<
    string,
    {
      account: string | number;
      row: Pick<ImportRow, 'date' | 'currency' | 'amountMinor'>;
      remaining: bigint;
    }
  >();

  for (const invoice of ledger.pendingCfdi ?? []) {
    invoices.set(invoice.uuid, {
      account: invoice.accountId,
      row: invoice,
      remaining: BigInt(invoice.amountMinor) - activePaid(ledger, invoice),
    });
  }

  for (const { input, account } of selected) {
    const uuid = reference(input);

    if (input.cfdi?.type === 'pending' && uuid && input.amountMinor) {
      invoices.set(uuid, { account, row: input, remaining: BigInt(input.amountMinor) });
    }
  }

  return invoices;
}

export function validateCfdiSelections(ledger: Ledger, plan: FinalizedImportReconciliationPlan) {
  const selected = selectedCfdiRows(plan);
  const payments = selected.filter(({ input }) => input.cfdi?.type === 'payment');

  if (!payments.length) {
    return;
  }

  const invoices = selectedInvoices(ledger, selected);

  for (const { input, account } of payments) {
    const invoice = input.cfdi?.type === 'payment' && invoices.get(input.cfdi.invoice?.toLowerCase() ?? '');

    if (!invoice || invoice.account !== account || !input.amountMinor || !matchesPayment(invoice.row, input)) {
      throw new Error('cfdi_payment_selection_invalid');
    }

    invoice.remaining -= BigInt(input.amountMinor);

    if (invoice.remaining < 0n) {
      throw new Error('cfdi_payment_selection_invalid');
    }
  }
}

export function applyCfdiPayment(
  ledger: Ledger,
  row: ImportRow,
  accountId: string,
  movementId: string,
  action: 'post' | 'link',
): Ledger {
  const uuid = reference(row);
  const invoices = ledger.pendingCfdi ?? [];
  const invoice = invoices.find((candidate) => canSettleInvoice(ledger, candidate, row, accountId));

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

  let next = ledger;

  if (action === 'link') {
    if (!paymentMatchesMovement(ledgerMovement(ledger, movementId), row, accountId, invoice.kind)) {
      throw new Error('match_invalid');
    }
  } else {
    next = postMovement(
      ledger,
      movementId,
      { kind: invoice.kind, accountId, amountMinor: row.amountMinor, date: row.date, note: invoice.note },
      invoice.category ?? undefined,
    );
  }

  const evidence = { ...row, category: null };

  next = attachImportSource(next, ledgerMovement(next, movementId), evidence, { action }, invoice.source);
  next = attachImportSource(next, ledgerMovement(next, movementId), evidence, { action }, row.source);
  const payment = { uuid, row: row.source.row, amountMinor: row.amountMinor, movementId };

  return {
    ...next,
    pendingCfdi: invoices.map((entry) =>
      entry === invoice ? { ...entry, payments: [...entry.payments, payment] } : entry,
    ),
  };
}
