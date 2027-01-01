import { Component, LOCALE_ID, computed, inject, input, linkedSignal, output, resource, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  accountInput,
  applyImportDecisions,
  budgetLinePeriod,
  categorySpending,
  notItemizedMinor,
  classifyImportReconciliation,
  currency,
  DuplicateImportReferenceError,
  formatMoney,
  importAccountLabel,
  importReconciliationTargets,
  isCfdiPaymentGroup,
  LedgerMovementLimit,
  merchantMatcher,
  merchantWritesEnabled,
  needsImportDestination,
  parseMoney,
  positiveMinor,
  validateImportReconciliation,
  type Currency,
  type ImportGroup,
  type ImportReconciliationDecision,
  type ImportReconciliationPlan,
  type ImportReconciliationRow,
  type ImportReconciliationRowOptions,
  type ImportReconciliationTarget,
  type ImportRow,
  type Ledger,
} from '@nive/finance';
import { Button, Card, Field, Input, Select } from '@nive/web-angular/ui';

import { merchantExpenseSuggestion } from '../../merchants/merchant-view';
import { importAccountRetryMessage, importCapacityMessage } from '../ledger-changes';
import { formatLedgerDate, formatLedgerMoney, ledgerCurrencyDisplay, LedgerDate } from '../ledger-view';

type DraftRow = {
  id: string;
  original: ImportRow;
  amount: string;
  code: Currency | '';
  date: string;
  kind: ImportRow['kind'];
  side: NonNullable<ImportRow['transfer']>['side'] | '';
  counterpartyAccountId: string;
  category: string;
  note: string;
  confirmed: boolean;
  choice: string;
};

export type ReviewedImportAccount = {
  accountId: string | null;
  group: ImportGroup;
  rows: ImportReconciliationRow[];
};

type ImportAccountPreview = { plan: ReviewedImportAccount; applyEffects: boolean; after?: Ledger };
type ImportBatchContext = { groupNumber: number; plan: ImportReconciliationPlan | null; error: Error | undefined };

@Component({
  selector: 'app-import-account',
  imports: [LedgerDate, FormsModule, Button, Card, Field, Input, Select],
  templateUrl: './import-account.html',
})
export class ImportAccount {
  private readonly locale = inject(LOCALE_ID);

  private readonly edits = signal(0);

  readonly before = input.required<Ledger>();
  private readonly matchMerchant = computed(() => merchantMatcher(this.before().merchants));

  readonly group = input.required<ImportGroup>();
  protected readonly accounts = computed(() => {
    const settlementOnly = isCfdiPaymentGroup(this.group());

    return this.before().accounts.filter(({ archived }) => !archived || settlementOnly);
  });
  protected readonly account = linkedSignal(() => {
    const proposed = this.group().account;
    const existing = this.accounts();

    if (proposed && 'id' in proposed) {
      return existing.find((item) => item.id === proposed.id)?.id ?? '';
    }

    return proposed ? 'new' : '';
  });
  protected readonly draft = linkedSignal(() => {
    const batch = this.group();
    const account = batch.account && 'name' in batch.account ? batch.account : null;
    const code: Currency | '' = account?.currency ?? '';

    return {
      id: crypto.randomUUID(),
      name: account?.name ?? '',
      code,
      opening:
        account?.currency && account.openingMinor !== null ? formatMoney(account.openingMinor, account.currency) : '',
      budgets: batch.budgets.map((line) => ({
        ...line,
        periodKind: line.periodKind ?? 'monthly',
        include: true,
        months: line.basisMonths.join(', '),
      })),
      rows: batch.rows.map((original): DraftRow => ({
        id: crypto.randomUUID(),
        original,
        date: original.date ?? '',
        code: original.currency ?? '',
        amount: original.amountMinor && original.currency ? formatMoney(original.amountMinor, original.currency) : '',
        category: original.category ?? '',
        note: original.note,
        kind: original.kind,
        side: original.transfer?.side ?? '',
        counterpartyAccountId: original.transfer?.counterpartyAccountId ?? '',
        confirmed: false,
        choice: '',
      })),
    };
  });
  protected readonly displayedRows = linkedSignal({
    source: () => this.matched()?.rows.filter(({ position }) => position.group === this.groupNumber()),
    computation: (rows, previous): ImportReconciliationRow[] => rows ?? previous?.value ?? [],
  });
  protected readonly preview = signal<ImportAccountPreview | null>(null);
  protected readonly invalid = signal<false | 'payment' | 'general'>(false);
  protected readonly reviewError = signal<string | null>(null);
  protected readonly reviewing = signal(false);

  protected readonly previewAccount = computed(() => {
    const preview = this.preview();

    if (!preview?.plan.accountId) {
      return undefined;
    }

    const { account } = preview.plan.group;

    if (preview.applyEffects && account && 'name' in account) {
      return accountInput.parse(account);
    }

    const existing = this.accounts().find(({ id }) => id === preview.plan.accountId);

    return existing && { ...existing, name: this.accountLabel(existing) };
  });

  readonly batch = input<ImportBatchContext>();

  protected readonly groupNumber = computed(() => this.batch()?.groupNumber ?? 1);

  protected readonly classification = resource({
    params: () => {
      if (this.batch()) {
        return undefined;
      }

      const batch = { requestId: this.request(), groups: [this.statementGroup()] };

      return { before: this.before(), batch, options: this.options() };
    },
    loader: ({ params: { before, batch, options } }) => classifyImportReconciliation(before, batch, options),
  });

  protected readonly classificationError = computed(() => this.batch()?.error ?? this.classification.error());
  protected readonly accountRetryMessage = computed(() => importAccountRetryMessage(this.classificationError()));
  protected readonly matched = computed(() => {
    const batch = this.batch();

    if (batch) {
      return batch.plan;
    }

    return this.classification.hasValue() ? this.classification.value() : null;
  });
  protected readonly targets = computed(() => {
    const plan = this.matched();

    return new Map(plan && importReconciliationTargets(this.before(), plan).map((target) => [target.id, target]));
  });
  protected readonly replayOnly = computed(
    () =>
      this.displayedRows().length > 0 &&
      this.displayedRows().every(({ recordedOutcome, allowedChoices }) => recordedOutcome && !allowedChoices.length),
  );
  protected readonly warnItems = computed(() =>
    this.before().movements.every(({ movement }) => !(movement.kind === 'expense' && movement.items !== undefined)),
  );

  protected readonly positive = positiveMinor;
  protected readonly currencies = currency.options;
  protected readonly itemizationMessages = {
    too_many_items: $localize`:@@importTooManyItems:This invoice has over 200 items. You can save the total.`,
    invalid_items: $localize`:@@importInvalidItems:We couldn’t use the invoice’s items. Check the total before saving.`,
    items_total: $localize`:@@importItemsTotal:The items don’t fit the expense total. Check the total before saving.`,
  };
  protected readonly spending = categorySpending;
  protected readonly budgetPeriod = budgetLinePeriod;
  protected readonly reasons: Record<ImportReconciliationRow['reason'], string> = {
    new: $localize`:@@importReasonNew:New movement`,
    recorded_bank_reference: $localize`:@@importReasonBankRecorded:Already in Nive.`,
    voided_bank_reference: $localize`:@@importReasonVoided:This bank reference appears only on voided movements. Choose whether to add or skip this row.`,
    cfdi_items_available: $localize`:@@importInvoiceItemsAvailable:Add items to the saved expense`,
    recorded_cfdi_reference: $localize`:@@importReasonInvoiceRecorded:Invoice reference already recorded`,
    voided_cfdi_reference: $localize`:@@importReasonInvoiceVoided:This invoice reference appears only on voided movements.`,
    repeated_reference: $localize`:@@importReasonRepeated:Reference repeated in this batch`,
    too_many_matches: $localize`:@@importReasonManyMatches:Too many transactions match. Skip this row and review the earlier transactions.`,
    possible_match: $localize`:@@importReasonMatch:Possible match with an existing movement`,
    historical_match: $localize`:@@importReasonHistory:Matches an earlier version of a movement`,
    competing_match: $localize`:@@importReasonCompeting:Two rows look like the same movement. Pick one.`,
    cfdi_owner_rfc_required: $localize`:@@importReasonOwnerRfcRequired:Check that your RFC matches the sender or recipient, then import the file again.`,
    cfdi_pending: $localize`:@@importReasonPendingInvoice:This invoice is waiting for payment.`,
    cfdi_invoice_posted: $localize`:@@importReasonInvoicePosted:An invoice is already recorded as a transaction.`,
    cfdi_payment: $localize`:@@importReasonInvoicePayment:This payment updates your invoices.`,
    cfdi_payment_exact: $localize`:@@importReasonPaymentExact:One transaction matches this payment.`,
    cfdi_payment_proposals: $localize`:@@importReasonPaymentProposals:Choose a transaction to link, or save the payment on its own.`,
    cfdi_payment_unmatched: $localize`:@@importReasonUnmatchedPayment:Import the matching invoices first. Check their currency, balance, and direction.`,
    cfdi_payment_currency_mismatch: $localize`:@@importReasonPaymentCurrency:Skip this payment. The payment, invoices, and account must use the same supported currency.`,
    cfdi_payment_total_mismatch: $localize`:@@importReasonPaymentTotal:The amounts applied to the invoices don’t add up to the payment total.`,
    cfdi_evidence: $localize`:@@importReasonInvoice:Review the invoice and any matching payments.`,
    legacy_transfer_match: $localize`:@@importReasonLegacyTransfer:This payment may already be recorded as income or expense. Check the earlier movement before adding a transfer.`,
    transfer_account_invalid: $localize`:@@importReasonTransferAccount:Choose two different active accounts with the same currency.`,
    account_unavailable: $localize`:@@importReasonAccount:Choose an active destination account or complete the new account details.`,
    currency_mismatch: $localize`:@@importReasonCurrency:The row and destination account have different currencies.`,
    incomplete: $localize`:@@importReasonIncomplete:Complete and confirm the source values before adding or linking.`,
    replay: $localize`:@@importReasonReplay:Already imported`,
  };

  readonly options = input.required<ImportReconciliationRowOptions[]>();
  readonly request = input.required<string>();
  readonly busy = input(false);
  readonly reviewed = output<ReviewedImportAccount | null>();

  readonly statementGroup = computed(() => {
    this.edits();

    return this.groupValue();
  });

  protected invoiceMerchant(row: ImportRow, decision: ImportReconciliationDecision): string {
    if (!merchantWritesEnabled || !row.merchantIssuer) {
      return '';
    }

    const ledger = this.before();
    const movement =
      decision.action === 'link' ? ledger.movements.find(({ id }) => id === decision.targetId)?.movement : undefined;
    const linked = movement?.kind === 'expense' ? movement.merchantId : undefined;
    const suggestion = linked
      ? undefined
      : merchantExpenseSuggestion(this.matchMerchant(), row.note, row.merchantIssuer);
    const merchant = ledger.merchants?.find(({ id }) => id === (linked ?? suggestion?.merchantId));

    if (!merchant) {
      return '';
    }

    return linked || (suggestion?.reason === 'exact' && row.cfdi?.type === 'standalone')
      ? $localize`:@@merchantInvoiceLinked:Merchant: ${merchant.name}:name:`
      : $localize`:@@merchantInvoiceSuggested:Suggested merchant: ${merchant.name}:name:`;
  }

  protected itemRemainder(row: ImportRow): string | undefined {
    if (!row.items?.length || !row.amountMinor || !row.currency) {
      return undefined;
    }

    const remaining = notItemizedMinor({ items: row.items, amountMinor: row.amountMinor });

    return remaining > 0n ? this.format(remaining.toString(), row.currency) : undefined;
  }

  protected format(amount: string, code: Currency): string {
    const display = ledgerCurrencyDisplay(this.before(), [
      code,
      this.destinationCurrency(),
      ...this.draft().rows.map((row) => row.code || undefined),
    ]);

    return formatLedgerMoney(amount, code, this.locale, this.preview() ? 'code' : display, true);
  }

  protected accountLabel(account: Ledger['accounts'][number]): string {
    return importAccountLabel(this.before().accounts, account);
  }

  protected sourceLabel(row: ImportRow): string {
    const source = row.source;
    const payment = row.cfdi?.type === 'payment' ? row.cfdi : undefined;

    return [
      source.format.toUpperCase(),
      source.document,
      source.sheet,
      source.row ? `${$localize`:@@importRowLabel:Row`} ${source.row}` : '',
      source.page ? `${$localize`:@@importPageLabel:Page`} ${source.page}` : '',
      source.reference,
      payment?.counterparty?.name,
      payment?.counterparty?.rfc,
      payment?.operationReference,
      ...(payment?.allocations.map(({ invoice }) => invoice) ?? []),
    ]
      .filter(Boolean)
      .join(' · ');
  }

  protected candidates(entry: ImportReconciliationRow, plan: ImportReconciliationPlan) {
    const pending = this.draft().rows;
    const posted = new Set(
      plan.rowOptions.flatMap(({ position, movementId }) => {
        if (!movementId) {
          return [];
        }

        if (position.group !== this.groupNumber()) {
          return [movementId];
        }

        const row = this.displayedRows()[position.row - 1];

        return this.choice(pending[position.row - 1], row) === 'post' ? [movementId] : [];
      }),
    );

    const targets = this.targets();
    const available = new Set([...posted, ...this.before().movements.map(({ id }) => id)]);

    return entry.candidateIds.flatMap((id) => {
      const target = targets.get(id);

      return target && available.has(id) ? [target] : [];
    });
  }

  protected targetLabel(
    { date, amountMinor, note, bankReferences, cfdiReferences, transfer }: ImportReconciliationTarget,
    labelDate = false,
    showAmount = false,
  ): string {
    const bank = $localize`:@@importBankReference:Bank reference`;
    const cfdi = $localize`:@@importCfdiUuid:CFDI UUID`;
    const movementDate = formatLedgerDate(date, this.locale);

    return [
      labelDate ? `${$localize`:@@importLinkMovementDate:Movement date`} ${movementDate}` : movementDate,
      showAmount && amountMinor && this.displayMinor(amountMinor),
      note,
      transfer && `${transfer.from} → ${transfer.to}`,
      ...(bankReferences ?? []).map((reference) => `${bank} ${reference}`),
      ...(cfdiReferences ?? []).map((reference) => `${cfdi} ${reference}`),
    ]
      .filter(Boolean)
      .join(' · ');
  }

  protected choice(row: DraftRow, entry: ImportReconciliationRow): string {
    if (
      entry.allowedChoices.some((action) => action !== 'link' && action === row.choice) ||
      entry.candidateIds.includes(row.choice)
    ) {
      return row.choice;
    }

    const decision = entry.decision;

    if (decision) {
      return decision.action === 'link' ? decision.targetId : decision.action;
    }

    return entry.reason === 'cfdi_payment_proposals' ? 'settle' : '';
  }

  protected displayMinor(amount: string, code = this.destinationCurrency()): string {
    return code ? this.format(amount, code) : amount;
  }

  protected paymentAmount(total: string, settlementAmountMinor?: string): string {
    return settlementAmountMinor
      ? $localize`:@@importPaymentSettlementAmount:Settle ${this.displayMinor(settlementAmountMinor)}:SETTLEMENT_AMOUNT: of ${total}:PAYMENT_TOTAL:`
      : total;
  }

  protected async review(event: Event): Promise<void> {
    event.preventDefault();
    const plan = this.matched();

    if (!event.isTrusted || !plan || this.reviewing() || this.busy()) {
      return;
    }

    this.invalid.set(false);
    this.reviewError.set(null);
    this.reviewing.set(true);

    try {
      const preview = await this.previewGroup(plan);

      if (this.matched() === plan) {
        this.preview.set(preview);
        this.reviewed.emit(preview.plan);
      }
    } catch (error) {
      if (error instanceof LedgerMovementLimit) {
        this.reviewError.set(importCapacityMessage(this.before()));
      } else if (error instanceof DuplicateImportReferenceError) {
        const { rows } = this.draft();
        const first = rows[error.first.row - 1];
        const second = rows[error.second.row - 1];
        const firstRow = first.original.source.row ?? error.first.row;
        const secondRow = second.original.source.row ?? error.second.row;

        this.reviewError.set(
          $localize`:@@importRepeatedReferenceError:Rows ${firstRow}:firstRow: and ${secondRow}:secondRow: share the same reference. Choose Skip row for one of them, then review again.`,
        );
      } else {
        const message = importAccountRetryMessage(error);

        if (message) {
          this.reviewError.set(message);
        } else {
          this.invalid.set(
            error instanceof Error && error.message === 'cfdi_payment_selection_invalid' ? 'payment' : 'general',
          );
        }
      }
    } finally {
      this.reviewing.set(false);
    }
  }

  protected basis(months: string): string[] {
    return months.trim() ? months.split(',').map((month) => month.trim()) : [];
  }

  protected edit(): void {
    this.preview.set(null);
    this.reviewError.set(null);
    this.reviewed.emit(null);
  }

  protected reclassify(row?: DraftRow): void {
    if (row) {
      row.choice = '';
    }

    this.edits.update((edits) => edits + 1);
  }

  private destinationCurrency(): Currency | undefined {
    return this.account() === 'new'
      ? this.draft().code || undefined
      : this.accounts().find(({ id }) => id === this.account())?.currency;
  }

  private async previewGroup(plan: ImportReconciliationPlan): Promise<ImportAccountPreview> {
    const draft = this.draft();
    const before = this.before();
    const groupNumber = this.groupNumber();
    const destination = this.account() === 'new' ? draft.id : this.account();
    const group: ImportGroup = {
      ...plan.batch.groups[groupNumber - 1],
      budgets: draft.budgets
        .filter((line) => line.include)
        .map(({ month, periodKind, periodStart, category, limitMinor, months }) => ({
          month,
          periodKind: periodStart === undefined ? undefined : periodKind,
          periodStart,
          category,
          limitMinor,
          basisMonths: this.basis(months),
        })),
    };
    const reviewedRows = this.displayedRows().map((entry, index) => ({
      ...entry,
      decision: this.decision(draft.rows[index], entry),
    }));
    const withBudgets = {
      ...plan.batch,
      groups: plan.batch.groups.map((item, i) => (i + 1 === groupNumber ? group : item)),
    };

    if (this.batch()) {
      if (
        reviewedRows.some(
          ({ decision, recordedOutcome, allowedChoices }) => !decision && (!recordedOutcome || allowedChoices.length),
        )
      ) {
        throw new Error('import_decision_required');
      }

      // Cross-account links and budgets are validated together when the batch is approved.
      const accountId = needsImportDestination({ ...plan, batch: withBudgets }, groupNumber)
        ? destination || null
        : null;
      const reviewed = { group, rows: reviewedRows, accountId };

      return { plan: reviewed, applyEffects: !plan.batchEffectsRecorded };
    }

    const approved = await validateImportReconciliation(before, {
      ...plan,
      batch: withBudgets,
      rows: reviewedRows,
    });
    const accountId = needsImportDestination(approved, 1) && group.account ? destination || null : null;
    const { ledger: after } = applyImportDecisions(before, approved, [accountId]);
    const reviewed = { group: approved.batch.groups[0], rows: approved.rows, accountId };

    return { plan: reviewed, applyEffects: !approved.batchEffectsRecorded, after };
  }

  private decision(row: DraftRow, entry: ImportReconciliationRow): ImportReconciliationDecision | undefined {
    const value = this.choice(row, entry);

    if (!value) {
      return undefined;
    }

    return value === 'post' || value === 'settle' || value === 'skip'
      ? { action: value }
      : { action: 'link', targetId: value };
  }

  private groupValue(): ImportGroup {
    const id = this.account();
    const draft = this.draft();
    let destination: ImportGroup['account'] = id ? { id } : null;

    if (id === 'new') {
      destination =
        accountInput.safeParse({
          name: draft.name,
          currency: draft.code,
          openingMinor: this.minor(draft.opening, draft.code),
        }).data ?? null;
    }

    return { account: destination, rows: draft.rows.map((row) => this.rowValue(row)), budgets: [] };
  }

  private minor(amount: string, code: Currency | ''): string | null {
    try {
      return code ? parseMoney(amount, code) : null;
    } catch {
      return null;
    }
  }

  private rowValue(item: DraftRow): ImportRow {
    if (item.original.cfdi) {
      return item.original;
    }

    return {
      ...item.original,
      currency: item.code || null,
      date: item.date || null,
      kind: item.kind,
      category: item.kind === 'transfer' ? null : item.category.trim() || null,
      note: item.note,
      amountMinor: positiveMinor.safeParse(this.minor(item.amount, item.code)).data ?? null,
      needsReview: item.original.needsReview && !item.confirmed,
      transfer:
        item.kind === 'transfer' && item.side && item.counterpartyAccountId
          ? { side: item.side, counterpartyAccountId: item.counterpartyAccountId }
          : undefined,
    };
  }
}
