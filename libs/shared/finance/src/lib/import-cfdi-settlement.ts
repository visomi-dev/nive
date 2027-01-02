/* eslint-disable max-lines -- Keep CFDI invoice settlement and its matching rules together. */
import { z } from 'zod';

import { pendingCfdiInvoice } from './cfdi-evidence';
import { invoiceHasCfdiPayment, invoiceOnActiveMovement } from './import-evidence';
import type { FinalizedImportReconciliationPlan, ImportReconciliationRow } from './import-reconciliation';
import type { ImportRow } from './imports';
import { merchantWritesEnabled } from './merchants';
import { retainSettledMerchantIssuer } from './personal-merchants';
import { ledgerAccount, ledgerMovement, type Ledger } from './ledger';

export const cfdiSettlementReasons = [
  'cfdi_pending',
  'cfdi_invoice_posted',
  'cfdi_payment',
  'cfdi_payment_unmatched',
  'cfdi_payment_currency_mismatch',
  'cfdi_payment_total_mismatch',
  'cfdi_payment_exact',
  'cfdi_payment_proposals',
] as const;

const cfdiUuid = (row: ImportRow) => z.uuid().safeParse(row.source.reference?.toLowerCase()).data;
const skip: ['skip'] = ['skip'];

type Invoice = z.infer<typeof pendingCfdiInvoice>;
type CashKind = Invoice['kind'];
type Payment = Extract<NonNullable<ImportRow['cfdi']>, { type: 'payment' }>;

function pendingInvoice(row: ImportRow, account: string | number) {
  return pendingCfdiInvoice.safeParse({
    uuid: cfdiUuid(row),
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

function paymentCurrencyMismatch(payment: ImportRow['cfdi'], cash: ImportRow['currency'], currency: string) {
  if (payment?.type !== 'payment') {
    return false;
  }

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

  if (paymentCurrencyMismatch(cfdi, row.currency, currency)) {
    return 'cfdi_payment_currency_mismatch' as const;
  }

  if (
    row.needsReview ||
    row.source.format !== 'cfdi' ||
    row.transfer ||
    !cfdiUuid(row) ||
    !row.date ||
    !row.amountMinor ||
    !row.currency ||
    !cfdi ||
    cfdi.type === 'standalone'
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

    const uuid = invoice.toLowerCase();

    amounts.set(uuid, (amounts.get(uuid) ?? 0n) + BigInt(amountMinor));
  }

  return amounts;
}

export function pendingInvoiceRecorded(ledger: Ledger, row: ImportRow): boolean {
  return ledger.pendingCfdi?.some(({ uuid }) => uuid === cfdiUuid(row)) ?? false;
}

function invoiceAlreadyRecorded(ledger: Ledger, row: ImportRow) {
  return pendingInvoiceRecorded(ledger, row) || invoiceOnActiveMovement(ledger, cfdiUuid(row));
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
  invoice: Pick<Invoice, 'kind' | 'currency' | 'date' | 'payments' | 'merchantIssuer'>;
  remaining: bigint;
};

function invoiceBalances(ledger: Ledger) {
  return new Map<string, InvoiceBalance>(
    (ledger.pendingCfdi ?? []).map((invoice) => [
      invoice.uuid,
      {
        account: invoice.accountId,
        invoice,
        remaining: invoice.payments.reduce(
          (remaining, { amountMinor }) => remaining - BigInt(amountMinor),
          BigInt(invoice.amountMinor),
        ),
      },
    ]),
  );
}

function includePendingInvoice(balances: Map<string, InvoiceBalance>, { row, account }: SettlementContext) {
  const uuid = cfdiUuid(row);

  if (uuid && row.amountMinor && row.date && row.currency && (row.kind === 'income' || row.kind === 'expense')) {
    balances.set(uuid, {
      account,
      remaining: BigInt(row.amountMinor),
      invoice: { kind: row.kind, currency: row.currency, date: row.date, payments: [] },
    });
  }
}

const allocationFits = ({ invoice, remaining }: InvoiceBalance, row: ImportRow, amount: bigint) =>
  row.date && invoice.currency === row.currency && invoice.date <= row.date && remaining >= amount;

function resolvePayment(ledger: Ledger, row: ImportRow, balances: ReadonlyMap<string, InvoiceBalance>) {
  if (row.cfdi?.type !== 'payment') {
    return;
  }

  const amounts = allocationAmounts(row.cfdi);

  if (!amounts) {
    return;
  }

  let kind: CashKind | undefined;
  let settledAmount = 0n;
  const allocations = [];
  const alreadyRecorded = new Set<string>();
  let hasLegacyAllocation = false;

  for (const [uuid, amount] of amounts) {
    const balance = balances.get(uuid);

    if (invoiceHasCfdiPayment(balance?.invoice, row.source)) {
      alreadyRecorded.add(uuid);
      continue;
    }

    if (invoiceOnActiveMovement(ledger, uuid)) {
      alreadyRecorded.add(uuid);
      hasLegacyAllocation = true;
      continue;
    }

    if (!balance || !allocationFits(balance, row, amount) || (kind && balance.invoice.kind !== kind)) {
      return;
    }

    kind = balance.invoice.kind;
    settledAmount += amount;
    allocations.push({ uuid, amount, balance });
  }

  const account = allocations[0]?.balance.account;
  const linkAccount = allocations.every(({ balance }) => balance.account === account) ? account : undefined;

  return {
    kind,
    allocations,
    alreadyRecorded,
    hasLegacyAllocation,
    linkAccount,
    settledAmount: settledAmount.toString(),
  };
}

export type PaymentLink = { amountMinor: string; partial: boolean };

type SettlementClassification = Pick<
  ImportReconciliationRow,
  'reason' | 'paymentKind' | 'settlementAmountMinor' | 'decision'
> & {
  allowedChoices: ImportReconciliationRow['allowedChoices'];
  candidateIds?: string[];
  paymentLink?: PaymentLink;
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
    return row.source.format === 'cfdi' ? { reason: 'incomplete', allowedChoices: skip } : undefined;
  }

  if (row.cfdi.type === 'standalone') {
    return row.source.format === 'cfdi' && row.kind !== 'transfer'
      ? undefined
      : { reason: 'incomplete', allowedChoices: skip };
  }

  if (!currency) {
    return { reason: 'account_unavailable', allowedChoices: skip };
  }

  const issue = settlementIssue(row, currency);

  if (issue) {
    return { reason: issue, allowedChoices: skip };
  }

  if (row.cfdi.type === 'pending') {
    if (pendingInvoiceRecorded(ledger, row)) {
      return { reason: 'recorded_cfdi_reference', allowedChoices: skip };
    }

    return invoiceOnActiveMovement(ledger, cfdiUuid(row))
      ? { reason: 'cfdi_invoice_posted', allowedChoices: skip }
      : { reason: 'cfdi_pending', allowedChoices: ['post', 'skip'] };
  }

  return classifyPayment(ledger, row, account, contexts);
}

function reviewInvoiceBalances(ledger: Ledger, contexts: readonly SettlementContext[]) {
  const balances = invoiceBalances(ledger);

  for (const context of contexts) {
    if (
      context.currency &&
      context.row.cfdi?.type === 'pending' &&
      !context.recordedOutcome &&
      !context.row.cfdiNeedsOwnerRfc &&
      !settlementIssue(context.row, context.currency) &&
      !invoiceAlreadyRecorded(ledger, context.row)
    ) {
      includePendingInvoice(balances, context);
    }
  }

  return balances;
}

function classifyPayment(
  ledger: Ledger,
  row: ImportRow,
  account: string | number,
  contexts: readonly SettlementContext[],
): SettlementClassification {
  const payment = resolvePayment(ledger, row, reviewInvoiceBalances(ledger, contexts));

  if (!payment) {
    return { reason: 'cfdi_payment_unmatched', allowedChoices: skip };
  }

  if (!payment.kind) {
    return {
      reason: payment.hasLegacyAllocation ? 'cfdi_invoice_posted' : 'recorded_cfdi_reference',
      allowedChoices: skip,
    };
  }

  const settlement = {
    paymentKind: payment.kind,
    ...(payment.alreadyRecorded.size > 0 && { settlementAmountMinor: payment.settledAmount }),
  };

  if (payment.linkAccount !== account) {
    return { ...paymentChoices([]), ...settlement };
  }

  const linked = linkedMovements(ledger);
  const paymentLink = {
    amountMinor: payment.settledAmount,
    partial: payment.alreadyRecorded.size > 0,
  };
  const matches = ledger.movements.flatMap(({ id, movement, sources, voided }) => {
    if (
      voided ||
      linked.has(id) ||
      movement.accountId !== account ||
      movement.kind !== payment.kind ||
      carriesRecordedAllocation(sources, payment.alreadyRecorded)
    ) {
      return [];
    }

    const match = paymentMovementMatch(
      row,
      movement,
      (sources ?? []).flatMap(({ format, reference }) => (format !== 'cfdi' && reference ? [reference] : [])),
      paymentLink,
    );

    return match.proposal ? [{ id, exact: match.exact }] : [];
  });
  const exact = matches.length === 1 && matches[0].exact ? matches[0].id : undefined;

  if (paymentLink.partial && matches.length > 1) {
    return { ...paymentChoices([]), ...settlement };
  }

  return {
    ...paymentChoices(
      matches.map(({ id }) => id),
      exact,
    ),
    ...settlement,
    paymentLink,
  };
}

function paymentChoices(candidateIds: string[], exact?: string): Omit<SettlementClassification, 'paymentKind'> {
  if (exact) {
    return {
      reason: 'cfdi_payment_exact',
      allowedChoices: ['settle', 'skip', 'link'],
      candidateIds,
      decision: { action: 'link', targetId: exact },
    };
  }

  if (candidateIds.length) {
    return {
      reason: 'cfdi_payment_proposals',
      allowedChoices: ['settle', 'skip', 'link'],
      candidateIds,
      decision: undefined,
    };
  }

  return {
    reason: 'cfdi_payment',
    allowedChoices: ['settle', 'skip'],
    candidateIds,
    decision: { action: 'settle' },
  };
}

export function competingCfdiPayment(entry: ImportReconciliationRow, partial?: boolean): ImportReconciliationRow {
  const repeated = entry.reason === 'repeated_reference' ? { reason: entry.reason, decision: undefined } : {};

  return partial && entry.candidateIds.length ? { ...entry, ...paymentChoices([]), ...repeated } : entry;
}

export function includePlannedCfdiPayment(
  entry: ImportReconciliationRow,
  paymentLink: PaymentLink,
  context: SettlementContext,
  contexts: readonly SettlementContext[],
  rows: readonly ImportReconciliationRow[],
): ImportReconciliationRow {
  if (!entry.paymentKind) {
    return entry;
  }

  const planned = contexts.flatMap(({ account, row, movementId }, index) =>
    movementId &&
    row.source.format !== 'cfdi' &&
    rows[index].allowedChoices.includes('post') &&
    account === context.account &&
    row.currency === context.row.currency &&
    row.kind === entry.paymentKind &&
    paymentMovementMatch(context.row, row, row.source.reference ? [row.source.reference] : [], paymentLink).proposal
      ? [movementId]
      : [],
  );

  const candidates = [...entry.candidateIds, ...planned];

  if (paymentLink.partial && candidates.length > 1) {
    return { ...entry, ...paymentChoices([]) };
  }

  // A statement row becomes cash only when the owner approves posting it.
  return planned.length ? { ...entry, ...paymentChoices(candidates) } : entry;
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

  const issuer =
    merchantWritesEnabled && ledger.merchants?.length && invoice.kind === 'expense' ? row.merchantIssuer : undefined;

  return {
    ...ledger,
    pendingCfdi: [...(ledger.pendingCfdi ?? []), { ...invoice, ...(issuer && { merchantIssuer: issuer }) }],
  };
}

function linkedMovements(ledger: Ledger) {
  return new Set(ledger.pendingCfdi?.flatMap(({ payments }) => payments.map(({ movementId }) => movementId)));
}

function carriesRecordedAllocation(
  sources: Ledger['movements'][number]['sources'],
  alreadyRecorded: ReadonlySet<string>,
) {
  return sources?.some(
    ({ format, reference }) => format === 'cfdi' && reference && alreadyRecorded.has(reference.toLowerCase()),
  );
}

function partyName(value: string) {
  return value.normalize('NFC').trim().replaceAll(/\s+/g, ' ').toUpperCase();
}

function matchesCounterparty(note: string, party: Payment['counterparty']) {
  if (!party) {
    return false;
  }

  const wholeNote = partyName(note);
  const specificRfc = party.rfc !== 'XAXX010101000' && party.rfc !== 'XEXX010101000';

  return (specificRfc && wholeNote === party.rfc) || (party.name !== undefined && wholeNote === partyName(party.name));
}

function paymentMovementMatch(
  row: ImportRow,
  movement: Pick<ImportRow, 'amountMinor' | 'date' | 'note'>,
  references: readonly string[],
  { amountMinor, partial }: PaymentLink,
) {
  const payment = row.cfdi?.type === 'payment' ? row.cfdi : undefined;
  const sameParty = matchesCounterparty(movement.note, payment?.counterparty);
  const sameAmount = movement.amountMinor === amountMinor;
  const sameDate = movement.date === row.date;
  const reference = payment?.operationReference;
  const sameReference = Boolean(reference && references.includes(reference));
  const matchingReferences =
    !payment?.unmatchableReference && sameReference && references.every((value) => value === reference);

  return {
    exact: sameAmount && sameDate && sameParty && matchingReferences,
    proposal:
      (!partial || sameAmount) && (sameReference || Number(sameAmount) + Number(sameDate) + Number(sameParty) >= 2),
  };
}

export function validateCfdiSelections(ledger: Ledger, plan: FinalizedImportReconciliationPlan) {
  const selected = plan.rows.flatMap(({ position: { group, row }, decision, paymentKind }) => {
    const source = plan.batch.groups[group - 1];
    const input = source.rows[row - 1];
    const account = source.account && 'id' in source.account ? source.account.id : group;

    return input.cfdi && decision && decision.action !== 'skip' ? [{ row: input, account, paymentKind, decision }] : [];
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

  for (const { row, account, paymentKind, decision } of payments) {
    const payment = resolvePayment(ledger, row, balances);

    if (
      !payment?.kind ||
      payment.kind !== paymentKind ||
      (decision.action === 'link' && payment.linkAccount !== account)
    ) {
      throw new Error('cfdi_payment_selection_invalid');
    }

    for (const { balance, amount } of payment.allocations) {
      balance.remaining -= amount;
    }
  }
}

function requirePaymentMovement(
  ledger: Ledger,
  accountId: string,
  movementId: string,
  payment: NonNullable<ReturnType<typeof resolvePayment>>,
) {
  const { movement, sources, voided } = ledgerMovement(ledger, movementId);

  if (
    voided ||
    movement.accountId !== accountId ||
    payment.linkAccount !== movement.accountId ||
    movement.kind !== payment.kind ||
    carriesRecordedAllocation(sources, payment.alreadyRecorded) ||
    (payment.alreadyRecorded.size > 0 && payment.settledAmount !== movement.amountMinor) ||
    linkedMovements(ledger).has(movementId)
  ) {
    throw new Error('match_invalid');
  }
}

export function applyCfdiPayment(
  ledger: Ledger,
  row: ImportRow,
  currency: string,
  link?: { accountId: string; movementId: string },
): Ledger {
  const uuid = cfdiUuid(row);
  const payment = resolvePayment(ledger, row, invoiceBalances(ledger));

  if (!uuid || !row.source.row || !row.date || !payment?.kind || settlementIssue(row, currency)) {
    throw new Error('import_decision_invalid');
  }

  if (link) {
    requirePaymentMovement(ledger, link.accountId, link.movementId, payment);
  }

  const allocations = new Map(payment.allocations.map((item) => [item.uuid, item.amount.toString()]));
  const settledInvoice = payment.allocations.length === 1 ? payment.allocations[0].balance.invoice : undefined;
  const next = retainSettledMerchantIssuer(ledger, link?.movementId, settledInvoice?.merchantIssuer);
  const evidence = { uuid, row: row.source.row, date: row.date, ...(link && { movementId: link.movementId }) };

  return {
    ...next,
    pendingCfdi: next.pendingCfdi?.map((invoice) => {
      const amountMinor = allocations.get(invoice.uuid);

      return amountMinor ? { ...invoice, payments: [...invoice.payments, { ...evidence, amountMinor }] } : invoice;
    }),
  };
}
