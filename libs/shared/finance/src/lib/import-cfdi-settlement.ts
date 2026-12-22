import { z } from 'zod';

import { pendingCfdiInvoice } from './cfdi-evidence';
import type { FinalizedImportReconciliationPlan, ImportReconciliationRow } from './import-reconciliation';
import { attachImportSource, type ImportRow } from './imports';
import { ledgerAccount, ledgerMovement, postMovement, type Ledger, type MovementInput } from './ledger';

export const cfdiSettlementReasons = [
  'cfdi_pending',
  'cfdi_payment',
  'cfdi_payment_unmatched',
  'cfdi_payment_currency_mismatch',
  'cfdi_payment_total_mismatch',
  'cfdi_payment_cash_unavailable',
] as const;

const reference = (row: ImportRow) => z.uuid().safeParse(row.source.reference?.toLowerCase()).data;
const skip = ['skip'] as const;

type Invoice = z.infer<typeof pendingCfdiInvoice>;
type CashKind = Invoice['kind'];
type Payment = Extract<NonNullable<ImportRow['cfdi']>, { type: 'payment' }>;

function pendingInvoice(row: ImportRow, account: string | number) {
  return pendingCfdiInvoice.safeParse({
    uuid: reference(row),
    accountId: account,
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

function paymentCurrencyMismatch(payment: Payment, cash: ImportRow['currency'], currency: string) {
  if (payment.unsupportedCurrency) {
    return true;
  }

  if (!cash) {
    return false;
  }

  return cash !== currency || payment.allocations.some((item) => item.currency && item.currency !== cash);
}

function settlementIssue(row: ImportRow, currency: string) {
  const cfdi = row.cfdi;

  if (cfdi?.type === 'payment' && paymentCurrencyMismatch(cfdi, row.currency, currency)) {
    return 'cfdi_payment_currency_mismatch' as const;
  }

  if (
    row.needsReview ||
    row.source.format !== 'cfdi' ||
    row.transfer ||
    !reference(row) ||
    !row.date ||
    !row.amountMinor ||
    !row.currency ||
    !cfdi
  ) {
    return 'incomplete' as const;
  }

  if (cfdi.type === 'pending') {
    if (!pendingCfdiInvoice.shape.kind.safeParse(row.kind).success) {
      return 'incomplete' as const;
    }

    return row.currency === currency ? undefined : ('currency_mismatch' as const);
  }

  return paymentTotalIssue(cfdi, row.amountMinor, row.source.row);
}

function paymentTotalIssue(payment: Payment, cashAmount: string, position?: number) {
  const amounts = allocationAmounts(payment);

  if (!position || !amounts) {
    return 'incomplete' as const;
  }

  const total = [...amounts.values()].reduce((sum, amount) => sum + amount, 0n);

  return total === BigInt(cashAmount) ? undefined : ('cfdi_payment_total_mismatch' as const);
}

function allocationAmounts({ allocations }: Payment) {
  const amounts = new Map<string, bigint>();

  for (const { invoice, currency, amountMinor } of allocations) {
    if (!invoice || !currency || !amountMinor) {
      return;
    }

    amounts.set(invoice, (amounts.get(invoice) ?? 0n) + BigInt(amountMinor));
  }

  return amounts;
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
  const uuid = reference(row);
  const start = row.source.row;

  if (!start || row.cfdi?.type !== 'payment') {
    return false;
  }

  const end = start + row.cfdi.allocations.length;

  // Older imports used each allocation's file row as its payment identity.
  return ledger.pendingCfdi?.some(({ payments }) =>
    payments.some((payment) => payment.uuid === uuid && payment.row >= start && payment.row < end),
  );
}

function sameCash(left: MovementInput, right: MovementInput) {
  return (
    left.amountMinor === right.amountMinor &&
    left.date === right.date &&
    left.accountId === right.accountId &&
    left.kind === right.kind
  );
}

function activePaid(ledger: Ledger, invoice: Invoice) {
  return invoice.payments.reduce((sum, { movementId, amountMinor, movementRevision }) => {
    const entry = ledger.movements.find(({ id }) => id === movementId);

    if (
      !entry ||
      entry.voided ||
      entry.movement.accountId !== invoice.accountId ||
      entry.movement.kind !== invoice.kind
    ) {
      return sum;
    }

    // Older allocations have no link revision. Check their original single-allocation amount
    // and require the available history to agree with the movement's current cash details.
    if (movementRevision === undefined && amountMinor !== entry.movement.amountMinor) {
      return sum;
    }

    const changed = entry.revisions?.some(
      ({ revision, movement }) => revision >= (movementRevision ?? 0) && !sameCash(movement, entry.movement),
    );

    return changed ? sum : sum + BigInt(amountMinor);
  }, 0n);
}

type SettlementContext = {
  row: ImportRow;
  account: string | number;
  currency?: string;
  movementId?: string;
  recordedOutcome?: ImportReconciliationRow['recordedOutcome'];
};

type InvoiceBalance = {
  account: string | number;
  invoice: Pick<Invoice, 'kind' | 'currency' | 'date' | 'note' | 'category'>;
  remaining: bigint;
};

function invoiceBalances(ledger: Ledger) {
  return new Map<string, InvoiceBalance>(
    (ledger.pendingCfdi ?? []).map((invoice) => [
      invoice.uuid,
      { account: invoice.accountId, invoice, remaining: BigInt(invoice.amountMinor) - activePaid(ledger, invoice) },
    ]),
  );
}

function includePendingInvoice(balances: Map<string, InvoiceBalance>, { row, account }: SettlementContext) {
  const uuid = reference(row);

  if (uuid && row.amountMinor && row.date && row.currency && (row.kind === 'income' || row.kind === 'expense')) {
    balances.set(uuid, {
      account,
      remaining: BigInt(row.amountMinor),
      invoice: { kind: row.kind, currency: row.currency, date: row.date, note: row.note, category: row.category },
    });
  }
}

function resolvePayment(row: ImportRow, account: string | number, balances: ReadonlyMap<string, InvoiceBalance>) {
  if (row.cfdi?.type !== 'payment' || !row.date) {
    return;
  }

  const amounts = allocationAmounts(row.cfdi);

  if (!amounts) {
    return;
  }

  let kind: CashKind | undefined;
  const allocations = [];

  for (const [uuid, amount] of amounts) {
    const balance = balances.get(uuid);

    if (
      balance?.account !== account ||
      balance.invoice.currency !== row.currency ||
      balance.invoice.date > row.date ||
      balance.remaining < amount ||
      (kind && balance.invoice.kind !== kind)
    ) {
      return;
    }

    kind = balance.invoice.kind;
    allocations.push({ uuid, amount, balance });
  }

  return kind ? { kind, allocations } : undefined;
}

type SettlementClassification = Pick<ImportReconciliationRow, 'reason' | 'paymentKind'> & {
  allowedChoices: readonly ('post' | 'skip' | 'link')[];
  candidateIds?: string[];
};

export function classifyCfdiSettlement(
  ledger: Ledger,
  { row, account, currency, recordedOutcome }: SettlementContext,
  contexts: readonly SettlementContext[],
): SettlementClassification | undefined {
  if (recordedOutcome) {
    return;
  }

  if (row.source.format === 'cfdi' && row.cfdiNeedsOwnerRfc) {
    return { reason: 'cfdi_owner_rfc_required', allowedChoices: skip };
  }

  if (!row.cfdi) {
    return;
  }

  if (!currency) {
    return { reason: 'account_unavailable', allowedChoices: skip };
  }

  const issue = settlementIssue(row, currency);

  if (issue) {
    return { reason: issue, allowedChoices: skip };
  }

  if (row.cfdi.type === 'pending') {
    return invoiceAlreadyRecorded(ledger, row)
      ? { reason: 'recorded_cfdi_reference', allowedChoices: skip }
      : { reason: 'cfdi_pending', allowedChoices: ['post', 'skip'] };
  }

  if (paymentAlreadyRecorded(ledger, row)) {
    return { reason: 'recorded_cfdi_reference', allowedChoices: skip };
  }

  return classifyPayment(ledger, row, account, currency, contexts);
}

function classifyPayment(
  ledger: Ledger,
  row: ImportRow,
  account: string | number,
  currency: string,
  contexts: readonly SettlementContext[],
): SettlementClassification {
  const balances = invoiceBalances(ledger);

  for (const context of contexts) {
    if (
      context.account === account &&
      context.row.cfdi?.type === 'pending' &&
      !context.recordedOutcome &&
      !context.row.cfdiNeedsOwnerRfc &&
      !settlementIssue(context.row, currency) &&
      !invoiceAlreadyRecorded(ledger, context.row)
    ) {
      includePendingInvoice(balances, context);
    }
  }

  const payment = resolvePayment(row, account, balances);

  if (!payment) {
    return { reason: 'cfdi_payment_unmatched', allowedChoices: skip };
  }

  const matches = ledger.movements.filter((entry) => paymentMatchesMovement(entry, row, account, payment.kind));
  const candidateIds = matches.filter(canLinkPayment).map(({ id }) => id);

  return {
    reason: matches.length && !candidateIds.length ? 'cfdi_payment_cash_unavailable' : 'cfdi_payment',
    allowedChoices: paymentChoices(matches.length > 0, candidateIds),
    paymentKind: payment.kind,
    candidateIds,
  };
}

function paymentChoices(hasMatchingCash: boolean, candidateIds: string[]): ImportReconciliationRow['allowedChoices'] {
  if (candidateIds.length) {
    return ['skip', 'link'];
  }

  return hasMatchingCash ? ['skip'] : ['post', 'skip'];
}

export function includePlannedCfdiPayment(
  entry: ImportReconciliationRow,
  context: SettlementContext,
  contexts: readonly SettlementContext[],
  rows: readonly ImportReconciliationRow[],
): ImportReconciliationRow {
  if (!entry.paymentKind) {
    return entry;
  }

  const matching = contexts.filter(
    ({ account, row }, index) =>
      row.source.format !== 'cfdi' &&
      rows[index].allowedChoices.includes('post') &&
      account === context.account &&
      row.currency === context.row.currency &&
      row.kind === entry.paymentKind &&
      row.amountMinor === context.row.amountMinor &&
      row.date === context.row.date,
  );
  const candidateIds = [
    ...entry.candidateIds,
    ...matching.flatMap(({ movementId }) => (movementId ? [movementId] : [])),
  ];
  const hasMatchingCash = matching.length > 0 || !entry.allowedChoices.includes('post');

  return {
    ...entry,
    reason: hasMatchingCash && !candidateIds.length ? 'cfdi_payment_cash_unavailable' : 'cfdi_payment',
    allowedChoices: paymentChoices(hasMatchingCash, candidateIds),
    candidateIds,
  };
}

export function plannedInvoiceCandidates(
  invoice: SettlementContext,
  contexts: readonly SettlementContext[],
  rows: readonly ImportReconciliationRow[],
): string[] {
  return contexts.flatMap(({ account, row, movementId }, index) =>
    movementId &&
    row.source.format !== 'cfdi' &&
    rows[index].allowedChoices.includes('post') &&
    account === invoice.account &&
    row.currency === invoice.row.currency &&
    row.kind === invoice.row.kind &&
    row.amountMinor === invoice.row.amountMinor &&
    (!row.category || !invoice.row.category || row.category === invoice.row.category)
      ? [movementId]
      : [],
  );
}

export function recordPendingInvoice(ledger: Ledger, row: ImportRow, accountId: string): Ledger {
  const invoice = pendingInvoice(row, accountId);

  if (
    !invoice ||
    settlementIssue(row, ledgerAccount(ledger, accountId).currency) ||
    invoiceAlreadyRecorded(ledger, row)
  ) {
    throw new Error('import_decision_invalid');
  }

  return { ...ledger, pendingCfdi: [...(ledger.pendingCfdi ?? []), invoice] };
}

function paymentMatchesMovement(
  { movement, voided }: Ledger['movements'][number],
  row: ImportRow,
  account: string | number,
  kind: CashKind,
) {
  return (
    !voided &&
    movement.accountId === account &&
    movement.kind === kind &&
    movement.amountMinor === row.amountMinor &&
    movement.date === row.date
  );
}

function canLinkPayment({ sources }: Ledger['movements'][number]) {
  return (sources?.length ?? 0) < 32 && !sources?.some((source) => source.format === 'cfdi');
}

export function validateCfdiSelections(ledger: Ledger, plan: FinalizedImportReconciliationPlan) {
  const selected = plan.rows.flatMap(({ position: { group, row }, decision, paymentKind }) => {
    const source = plan.batch.groups[group - 1];
    const input = source.rows[row - 1];
    const account = source.account && 'id' in source.account ? source.account.id : group;

    return input.cfdi && decision && decision.action !== 'skip' ? [{ row: input, account, paymentKind }] : [];
  });
  const payments = selected.filter(({ row }) => row.cfdi?.type === 'payment');

  if (!payments.length) {
    return;
  }

  const balances = invoiceBalances(ledger);

  for (const context of selected) {
    if (context.row.cfdi?.type === 'pending') {
      includePendingInvoice(balances, context);
    }
  }

  for (const { row, account, paymentKind } of payments) {
    const payment = resolvePayment(row, account, balances);

    if (!payment || payment.kind !== paymentKind) {
      throw new Error('cfdi_payment_selection_invalid');
    }

    for (const { balance, amount } of payment.allocations) {
      balance.remaining -= amount;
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
  const payment = resolvePayment(row, accountId, invoiceBalances(ledger));

  if (
    !uuid ||
    !row.source.row ||
    !row.date ||
    !row.amountMinor ||
    !payment ||
    settlementIssue(row, ledgerAccount(ledger, accountId).currency) ||
    paymentAlreadyRecorded(ledger, row)
  ) {
    throw new Error('import_decision_invalid');
  }

  let next = ledger;

  if (action === 'link') {
    const target = ledgerMovement(ledger, movementId);

    if (!paymentMatchesMovement(target, row, accountId, payment.kind) || !canLinkPayment(target)) {
      throw new Error('match_invalid');
    }
  } else {
    const { note, category } = paymentCashDetails(payment.allocations);

    next = postMovement(
      ledger,
      movementId,
      {
        kind: payment.kind,
        accountId,
        amountMinor: row.amountMinor,
        date: row.date,
        note,
      },
      category,
    );
  }

  const movement = ledgerMovement(next, movementId);

  next = attachImportSource(next, movement, { ...row, category: null }, { action }, row.source);

  const allocations = new Map(payment.allocations.map((item) => [item.uuid, item.amount.toString()]));
  const evidence = { uuid, row: row.source.row, movementId, movementRevision: movement.revision ?? 0 };

  return {
    ...next,
    pendingCfdi: ledger.pendingCfdi?.map((invoice) => {
      const amountMinor = allocations.get(invoice.uuid);

      return amountMinor ? { ...invoice, payments: [...invoice.payments, { ...evidence, amountMinor }] } : invoice;
    }),
  };
}

function paymentCashDetails(allocations: { balance: InvoiceBalance }[]) {
  const first = allocations[0].balance.invoice;
  const note = allocations.length === 1 ? first.note : '';
  const category = allocations.every(({ balance }) => balance.invoice.category === first.category)
    ? (first.category ?? undefined)
    : undefined;

  return { note, category };
}
