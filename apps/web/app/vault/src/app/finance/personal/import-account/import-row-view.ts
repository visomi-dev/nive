import {
  isCfdiPaymentGroup,
  merchantWritesEnabled,
  type Currency,
  type ImportGroup,
  type ImportReconciliationDecision,
  type ImportReconciliationRow,
  type ImportReconciliationTarget,
  type ImportRow,
  type Ledger,
  type merchantMatcher,
} from '@nive/finance';

import { merchantExpenseSuggestion } from '../../merchants/merchant-view';
import { formatLedgerDate } from '../ledger-view';

export function availableImportAccounts(ledger: Ledger, group: ImportGroup, code?: Currency | null) {
  const settlementOnly = isCfdiPaymentGroup(group);

  return ledger.accounts.filter(
    ({ archived, currency }) => (!archived || settlementOnly) && (!code || currency === code),
  );
}

export const itemizationMessages = {
  too_many_items: $localize`:@@importTooManyItems:This invoice has over 200 items. You can save the total.`,
  invalid_items: $localize`:@@importInvalidItems:We couldn’t use the invoice’s items. Check the total before saving.`,
  items_total: $localize`:@@importItemsTotal:The items don’t fit the expense total. Check the total before saving.`,
};
const reasons: Record<ImportReconciliationRow['reason'], string> = {
  new: $localize`:@@importReasonNew:New movement`,
  recorded_bank_reference: $localize`:@@importReasonBankRecorded:Already in Nive.`,
  voided_bank_reference: $localize`:@@importReasonVoided:This bank reference appears only on voided movements. Choose whether to add or skip the transaction.`,
  cfdi_items_available: $localize`:@@importInvoiceItemsAvailable:Add items to the saved expense`,
  recorded_cfdi_reference: $localize`:@@importReasonInvoiceRecorded:Invoice reference already recorded`,
  voided_cfdi_reference: $localize`:@@importReasonInvoiceVoided:This invoice reference appears only on voided movements.`,
  repeated_reference: $localize`:@@importReasonRepeated:Reference repeated in this batch`,
  too_many_matches: $localize`:@@importReasonManyMatches:Too many transactions match. Skip this one and review the earlier transactions.`,
  possible_match: $localize`:@@importReasonMatch:Possible match with an existing movement`,
  historical_match: $localize`:@@importReasonHistory:Matches an earlier version of a movement`,
  competing_match: $localize`:@@importReasonCompeting:Two entries look like the same transaction. Choose one.`,
  cfdi_owner_rfc_required: $localize`:@@importReasonOwnerRfcRequired:Check that your RFC matches the sender or recipient, then import the file again.`,
  cfdi_pending: $localize`:@@importReasonPendingInvoice:This invoice is waiting for payment.`,
  cfdi_invoice_posted: $localize`:@@importReasonInvoicePosted:An invoice is already recorded as a transaction.`,
  cfdi_payment: $localize`:@@importReasonInvoicePayment:This payment updates your invoices.`,
  cfdi_payment_exact: $localize`:@@importReasonPaymentExact:One transaction matches this payment.`,
  cfdi_payment_proposals: $localize`:@@importReasonPaymentProposals:Choose a matching transaction or save the payment on its own.`,
  cfdi_payment_unmatched: $localize`:@@importReasonUnmatchedPayment:Import the matching invoices first. Check their currency, balance, and direction.`,
  cfdi_payment_currency_mismatch: $localize`:@@importReasonPaymentCurrency:Skip this payment. The payment, invoices, and account must use the same supported currency.`,
  cfdi_payment_total_mismatch: $localize`:@@importReasonPaymentTotal:The amounts applied to the invoices don’t add up to the payment total.`,
  cfdi_evidence: $localize`:@@importReasonInvoice:Review the invoice and any matching payments.`,
  legacy_transfer_match: $localize`:@@importReasonLegacyTransfer:This payment may already be recorded as income or expense. Check the earlier movement before adding a transfer.`,
  transfer_account_invalid: $localize`:@@importReasonTransferAccount:Choose two different active accounts with the same currency.`,
  account_unavailable: $localize`:@@importReasonAccount:Choose an active destination account or complete the new account details.`,
  currency_mismatch: $localize`:@@importReasonCurrency:The transaction and account use different currencies.`,
  incomplete: $localize`:@@importReasonIncomplete:Review and confirm these details.`,
  replay: $localize`:@@importReasonReplay:Already imported`,
};

const routineReasons = new Set<ImportReconciliationRow['reason']>([
  'new',
  'cfdi_evidence',
  'possible_match',
  'cfdi_items_available',
  'cfdi_payment_exact',
]);

export function visibleReason(entry: ImportReconciliationRow): string {
  return routineReasons.has(entry.reason) ? '' : reasonLabel(entry);
}

export const movementTitle = $localize`:@@importTransaction:Transaction`;

export function sourceLabel({ source }: ImportRow): string {
  return [
    source.format.toUpperCase(),
    source.document,
    source.sheet,
    source.row ? `${$localize`:@@importRowLabel:Position`} ${source.row}` : '',
    source.page ? `${$localize`:@@importPageLabel:Page`} ${source.page}` : '',
    source.reference,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function invoiceFacts(row: ImportRow, fileName: string) {
  const { source } = row;
  const payment = row.cfdi?.type === 'payment' ? row.cfdi : undefined;

  return [
    { label: $localize`:@@importTaxFolio:Tax folio`, value: source.reference },
    { label: $localize`:@@importSourceFile:File`, value: fileName || source.document },
    { label: $localize`:@@importMerchantRfc:Merchant RFC`, value: row.merchantIssuer?.rfc },
    { label: $localize`:@@importSourceFormat:Format`, value: source.format.toUpperCase() },
    { label: $localize`:@@importSourceDocument:Document`, value: fileName ? source.document : undefined },
    { label: $localize`:@@importSourceSheet:Sheet`, value: source.sheet },
    { label: $localize`:@@importRowLabel:Position`, value: source.row },
    { label: $localize`:@@importPageLabel:Page`, value: source.page },
    { label: $localize`:@@importPaymentCounterparty:Sender or recipient`, value: payment?.counterparty?.name },
    { label: $localize`:@@importPaymentCounterpartyRfc:Sender or recipient RFC`, value: payment?.counterparty?.rfc },
    { label: $localize`:@@importPaymentReference:Payment reference`, value: payment?.operationReference },
    {
      label: $localize`:@@importPaymentInvoices:Invoice folios`,
      value: payment?.allocations.map(({ invoice }) => invoice).join(', '),
    },
  ].filter(({ value }) => value);
}

export function invoiceTitle(row: ImportRow): string {
  const counterparty = row.cfdi?.type === 'payment' ? row.cfdi.counterparty?.name : undefined;
  const name = row.merchantIssuer?.name ?? counterparty ?? row.note;

  return name || $localize`:@@importInvoice:Invoice`;
}

export function optionsTitle(entry: ImportReconciliationRow, row: ImportRow): string {
  if (entry.reason === 'cfdi_items_available') {
    return $localize`:@@importLinkItems:Add items to expense`;
  }

  if (entry.paymentKind || row.source.format !== 'cfdi') {
    return $localize`:@@importLink:Match to an existing transaction`;
  }

  return row.kind === 'income'
    ? $localize`:@@importJoinIncome:Match to existing income`
    : $localize`:@@importJoinExpense:Match to an existing expense`;
}

export function postTitle(row: ImportRow, kind: ImportRow['kind']): string {
  if (row.cfdi?.type === 'pending') {
    return $localize`:@@importSavePendingInvoice:Save pending invoice`;
  }

  if (row.cfdi?.type === 'standalone') {
    return kind === 'income'
      ? $localize`:@@importNewIncome:Add as new income`
      : $localize`:@@importNewExpense:Add as a new expense`;
  }

  return row.source.format === 'cfdi'
    ? $localize`:@@importConfirmSettlement:Confirm payment and add transaction`
    : $localize`:@@importPost:Add movement`;
}

export function postDescription(row: ImportRow, date: string, locale: string): string {
  return row.source.format === 'cfdi' && date
    ? $localize`:@@importSaveOnDate:Saved with the date ${shortDate(date, locale)}:DATE:`
    : '';
}

export function itemCount(count: number): string {
  return $localize`:@@importItemCount:${count}:COUNT: items`;
}

export function moreCandidates(kind: ImportRow['kind'], count: number): string {
  return kind === 'expense'
    ? $localize`:@@importMoreExpenses:See ${count}:COUNT: more expenses`
    : $localize`:@@importMoreTransactions:See ${count}:COUNT: more transactions`;
}

export function shortDate(date: string, locale: string): string {
  return formatLedgerDate(date, locale).replaceAll(' de ', ' ');
}

export function reasonLabel(entry: ImportReconciliationRow): string {
  return reasons[entry.reason];
}

export function previewRows(rows: ImportReconciliationRow[], group: ImportGroup): ImportReconciliationRow[] {
  return [...rows].sort(
    (a, b) =>
      Number(group.rows[b.position.row - 1].source.format === 'cfdi') -
      Number(group.rows[a.position.row - 1].source.format === 'cfdi'),
  );
}

export function invoiceAlreadyRecorded(entry: ImportReconciliationRow): boolean {
  if (entry.allowedChoices.length === 0) {
    return Boolean(entry.recordedOutcome);
  }

  return (
    entry.allowedChoices.length === 1 &&
    entry.allowedChoices[0] === 'skip' &&
    ['recorded_cfdi_reference', 'cfdi_invoice_posted', 'replay'].includes(entry.reason)
  );
}

export function invoiceResult(
  entry: ImportReconciliationRow,
  row: ImportRow,
  targets: ReadonlyMap<string, ImportReconciliationTarget>,
  locale: string,
): string {
  if (invoiceAlreadyRecorded(entry)) {
    return $localize`:@@importAlreadySaved:Already saved`;
  }

  switch (entry.decision?.action) {
    case 'skip':
      return $localize`:@@importResultSkipped:Skipped`;
    case 'settle':
      return $localize`:@@importSettleInvoicePayment:Save the payment on its own`;
    case 'post':
      if (row.cfdi?.type === 'pending') {
        return $localize`:@@importSavePendingInvoice:Save pending invoice`;
      }

      return row.kind === 'income'
        ? $localize`:@@importResultIncome:New income`
        : $localize`:@@importResultExpense:New expense`;
    case 'link': {
      const target = targets.get(entry.decision.targetId);

      if (target) {
        const name = targetName(target);
        const date = shortDate(target.date, locale);

        return entry.reason === 'cfdi_items_available'
          ? $localize`:@@importResultItems:Items added to ${name}:NAME:, ${date}:DATE:`
          : $localize`:@@importResultJoined:Matched to ${name}:NAME:, ${date}:DATE:`;
      }

      return $localize`:@@importLink:Match to an existing transaction`;
    }
    default:
      return $localize`:@@importAlreadySaved:Already saved`;
  }
}

export function targetName(target: ImportReconciliationTarget): string {
  return target.note || movementTitle;
}

export function targetSummary(target: ImportReconciliationTarget, amount: string | undefined, locale: string): string {
  return [shortDate(target.date, locale), amount].filter(Boolean).join(' · ');
}

export function targetLabel(
  { date, note, bankReferences, cfdiReferences, transfer }: ImportReconciliationTarget,
  locale: string,
  labelDate: boolean,
  amount: string | undefined,
): string {
  const bank = $localize`:@@importBankReference:Bank reference`;
  const cfdi = $localize`:@@importCfdiUuid:CFDI UUID`;
  const movementDate = formatLedgerDate(date, locale);

  return [
    labelDate ? `${$localize`:@@importLinkMovementDate:Movement date`} ${movementDate}` : movementDate,
    amount,
    note,
    transfer && `${transfer.from} → ${transfer.to}`,
    ...(bankReferences ?? []).map((reference) => `${bank} ${reference}`),
    ...(cfdiReferences ?? []).map((reference) => `${cfdi} ${reference}`),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function paymentAmount(total: string, settlementAmount?: string): string {
  return settlementAmount
    ? $localize`:@@importPaymentSettlementAmount:Settle ${settlementAmount}:SETTLEMENT_AMOUNT: of ${total}:PAYMENT_TOTAL:`
    : total;
}

export function invoiceMerchant(
  ledger: Ledger,
  matchMerchant: ReturnType<typeof merchantMatcher>,
  row: ImportRow,
  decision: ImportReconciliationDecision,
): string {
  if (!merchantWritesEnabled || !row.merchantIssuer) {
    return '';
  }

  const movement =
    decision.action === 'link' ? ledger.movements.find(({ id }) => id === decision.targetId)?.movement : undefined;
  const linked = movement?.kind === 'expense' ? movement.merchantId : undefined;
  const suggestion = linked ? undefined : merchantExpenseSuggestion(matchMerchant, row.note, row.merchantIssuer);
  const merchant = ledger.merchants?.find(({ id }) => id === (linked ?? suggestion?.merchantId));

  if (!merchant) {
    return '';
  }

  return linked || (suggestion?.reason === 'exact' && row.cfdi?.type === 'standalone')
    ? $localize`:@@merchantInvoiceLinked:Merchant: ${merchant.name}:name:`
    : $localize`:@@merchantInvoiceSuggested:Suggested merchant: ${merchant.name}:name:`;
}
