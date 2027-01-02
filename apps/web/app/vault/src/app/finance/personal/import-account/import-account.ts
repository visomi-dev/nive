import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  type ElementRef,
  type OnInit,
  LOCALE_ID,
  TemplateRef,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  accountInput,
  applyImportDecisions,
  budgetLinePeriod,
  canPostImportMovement,
  categorySpending,
  notItemizedMinor,
  classifyImportReconciliation,
  currency,
  DuplicateImportReferenceError,
  formatMoney,
  importAccountLabel,
  importReconciliationTargets,
  LedgerMovementLimit,
  merchantMatcher,
  needsImportDestination,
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
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { Button, Field, Input, Select } from '@nive/web-angular/ui';

import { importAccountRetryMessage, importCapacityMessage } from '../ledger-changes';
import { formatLedgerMoney, ledgerCurrencyDisplay, LedgerDate } from '../ledger-view';

import { ImportOption } from './import-option/import-option';
import {
  draftAccount,
  draftImportRow,
  draftMinor,
  importRowFromDraft,
  incompleteDetails,
  rowNeedsAttention,
  type DraftRow,
} from './import-row-draft';
import * as rowView from './import-row-view';

export type ReviewedImportAccount = {
  accountId: string | null;
  group: ImportGroup;
  rows: ImportReconciliationRow[];
};

type ImportProposedAccount = NonNullable<ReturnType<typeof draftAccount>>;

type ImportAccountPreview = { plan: ReviewedImportAccount; applyEffects: boolean; after?: Ledger };
type ImportBatchContext = { groupNumber: number; plan: ImportReconciliationPlan | null; error: Error | undefined };

@Component({
  selector: 'app-import-account',
  imports: [ActionRow, LedgerDate, FormsModule, Button, Field, ImportOption, Input, NgTemplateOutlet, Select],
  templateUrl: './import-account.html',
  styleUrl: './import-account.css',
})
export class ImportAccount implements OnInit {
  private readonly edits = signal(0);
  private readonly choices = signal(0);

  private readonly form = viewChild<ElementRef<HTMLFormElement>>('editor');

  protected readonly locale = inject(LOCALE_ID);

  readonly before = input.required<Ledger>();
  readonly group = input.required<ImportGroup>();
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly invoiceCurrency = input<Currency | null | undefined>(undefined, { alias: 'invoice-currency' });

  protected readonly accounts = computed(() =>
    rowView.availableImportAccounts(this.before(), this.group(), this.invoiceCurrency()),
  );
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
    const code: Currency | '' = account?.currency ?? this.invoiceCurrency() ?? '';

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
      rows: batch.rows.map(draftImportRow),
    };
  });

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly invoiceRow = input<number | null>(null, { alias: 'invoice-row' });
  protected readonly invoiceAccountOpen = linkedSignal(() => {
    this.invoiceRow();
    this.group();
    const account = untracked(this.account);

    return !account || account === 'new';
  });
  protected readonly displayedRows = linkedSignal({
    source: () => this.matched()?.rows.filter(({ position }) => position.group === this.groupNumber()),
    computation: (rows, previous): ImportReconciliationRow[] => rows ?? previous?.value ?? [],
  });
  protected readonly preview = signal<ImportAccountPreview | null>(null);
  protected readonly invalid = signal<false | 'payment' | 'general'>(false);
  protected readonly reviewError = signal<string | null>(null);
  protected readonly reviewing = signal(false);

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly proposedAccounts = input<readonly ImportProposedAccount[]>([], { alias: 'proposed-accounts' });
  protected readonly otherProposals = computed(() => {
    const code = this.invoiceCurrency();
    const own = this.draft().id;

    return this.proposedAccounts().filter(({ id, account }) => id !== own && (!code || code === account.currency));
  });
  protected readonly sharedAccount = computed(() => this.otherProposals().find(({ id }) => id === this.account()));
  protected readonly shownRows = computed(() =>
    this.draft()
      .rows.map((row, index) => ({ row, index }))
      .filter(({ row, index }) =>
        this.invoiceRow() === null ? row.original.source.format !== 'cfdi' : index === this.invoiceRow(),
      ),
  );
  protected readonly matchMerchant = computed(() => merchantMatcher(this.before().merchants));
  protected readonly currencyDisplay = computed(() => {
    this.edits();

    return ledgerCurrencyDisplay(this.before(), [
      this.destinationCurrency(),
      ...this.draft().rows.map(({ code }) => code || undefined),
    ]);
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
  protected readonly destinationLabel = computed(() => {
    if (this.account() === 'new') {
      this.edits();

      return this.draft().name;
    }

    const account = this.accounts().find(({ id }) => id === this.account());

    return account ? this.accountLabel(account) : (this.sharedAccount()?.account.name ?? '');
  });

  protected readonly incompleteDetails = incompleteDetails;
  protected readonly rowNeedsAttention = rowNeedsAttention;
  protected readonly rowView = rowView;
  protected readonly positive = positiveMinor;
  protected readonly currencies = currency.options;
  protected readonly spending = categorySpending;
  protected readonly budgetPeriod = budgetLinePeriod;

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly previewMode = input<'edit' | 'inline' | 'grouped'>('inline', { alias: 'preview-mode' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly fileName = input('', { alias: 'file-name' });
  readonly changeRow = output<number>();
  readonly options = input.required<ImportReconciliationRowOptions[]>();
  readonly request = input.required<string>();
  readonly busy = input(false);
  readonly reviewed = output<ReviewedImportAccount | null>();
  readonly previewHeadingTemplate = viewChild('previewHeading', { read: TemplateRef });
  readonly previewRowsTemplate = viewChild('previewRows', { read: TemplateRef });

  readonly initialized = signal(false);

  readonly invoices = computed(() =>
    this.group().rows.flatMap((row, index) => {
      const entry = this.displayedRows()[index];

      return row.source.format === 'cfdi' && (!entry || !rowView.invoiceAlreadyRecorded(entry)) ? [index] : [];
    }),
  );
  readonly hasStatementRows = computed(() => this.group().rows.some(({ source }) => source.format !== 'cfdi'));
  readonly classified = computed(() => Boolean(this.matched()));
  readonly needsAccountSetup = computed(() => {
    const plan = this.matched();

    return Boolean(
      plan && !this.hasStatementRows() && !this.invoices().length && needsImportDestination(plan, this.groupNumber()),
    );
  });
  readonly savingItems = computed(() => {
    const preview = this.preview();

    return (
      preview?.plan.rows.some(({ decision }, index) => {
        const row = preview.plan.group.rows[index];

        if (!row.items?.length || !decision || !canPostImportMovement(row)) {
          return false;
        }

        if (decision.action === 'post') {
          return row.kind === 'expense';
        }

        if (decision.action === 'link') {
          const target = this.before().movements.find(({ id }) => id === decision.targetId);

          return target
            ? target.movement.kind === 'expense' && target.movement.items === undefined
            : row.kind === 'expense';
        }

        return false;
      }) ?? false
    );
  });
  readonly proposedAccount = computed((): ImportProposedAccount | undefined => {
    this.edits();
    const creating = this.invoiceCurrency() !== undefined && this.account() === 'new';

    return creating ? draftAccount(this.draft()) : undefined;
  });
  readonly statementGroup = computed(() => {
    this.edits();

    return this.groupValue();
  });
  readonly previewAccount = computed(() => {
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

  ngOnInit(): void {
    this.initialized.set(true);
  }

  canAdvance(index: number): boolean {
    const entry = this.displayedRows()[index];

    return Boolean(
      this.matched() && entry && entry.reason !== 'account_unavailable' && this.choice(this.draft().rows[index], entry),
    );
  }

  checkEditor(): boolean {
    if (this.form()?.nativeElement.checkValidity() === false) {
      this.invalid.set('general');

      return false;
    }

    this.invalid.set(false);

    return true;
  }

  async review(event: Event): Promise<boolean> {
    event.preventDefault();
    const plan = this.matched();

    if (!event.isTrusted || !plan || this.reviewing() || this.busy() || !this.checkEditor()) {
      return false;
    }

    this.invalid.set(false);
    this.reviewError.set(null);
    this.reviewing.set(true);

    try {
      const preview = await this.previewGroup(plan);

      if (this.matched() === plan) {
        this.preview.set(preview);
        this.reviewed.emit(preview.plan);

        return true;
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
          $localize`:@@importRepeatedReferenceError:Transactions at positions ${firstRow}:firstRow: and ${secondRow}:secondRow: share a reference. Skip one and review again.`,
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

    return false;
  }

  edit(): void {
    this.preview.set(null);
    this.reviewError.set(null);
    this.reviewed.emit(null);
  }

  protected itemRemainder(row: ImportRow): string | undefined {
    if (!row.items?.length || !row.amountMinor || !row.currency) {
      return undefined;
    }

    const remaining = notItemizedMinor({ items: row.items, amountMinor: row.amountMinor });

    return remaining > 0n ? this.format(remaining.toString(), row.currency) : undefined;
  }

  protected format(amount: string, code: Currency): string {
    if (this.previewMode() !== 'edit' && (this.preview() || this.replayOnly())) {
      const accountCurrency = this.previewAccount()?.currency ?? this.destinationCurrency();

      return formatLedgerMoney(amount, code, this.locale, code === accountCurrency ? 'own' : 'code', true);
    }

    return formatLedgerMoney(amount, code, this.locale, this.currencyDisplay(), true);
  }

  protected accountLabel(account: Ledger['accounts'][number]): string {
    return importAccountLabel(this.before().accounts, account);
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

    const candidates = entry.candidateIds.flatMap((id) => {
      const target = targets.get(id);

      return target && available.has(id) ? [target] : [];
    });
    const row = pending[entry.position.row - 1];

    if (row.original.source.format !== 'cfdi' || !row.date) {
      return candidates;
    }

    const date = Date.parse(row.date);
    const distance = (target: ImportReconciliationTarget) => Math.abs(Date.parse(target.date) - date);

    return candidates.sort((a, b) => distance(a) - distance(b));
  }

  protected displayMinorForDraft(row: DraftRow): string {
    const amount = draftMinor(row.amount, row.code);

    return amount !== null && row.code && positiveMinor.safeParse(amount).success ? this.format(amount, row.code) : '';
  }

  protected extraCandidateChosen(
    matches: ImportReconciliationTarget[],
    row: DraftRow,
    entry: ImportReconciliationRow,
  ): boolean {
    const choice = this.choice(row, entry);

    return matches.slice(3).some(({ id }) => id === choice);
  }

  protected choose(row: DraftRow, value: string): void {
    row.choice = value;
    this.choices.update((count) => count + 1);
  }

  protected choice(row: DraftRow, entry: ImportReconciliationRow): string {
    this.choices();

    if (
      entry.allowedChoices.some((action) => action !== 'link' && action === row.choice) ||
      entry.candidateIds.includes(row.choice)
    ) {
      return row.choice;
    }

    if (row.original.source.format === 'cfdi') {
      return entry.allowedChoices.includes('skip') && rowView.invoiceAlreadyRecorded(entry) ? 'skip' : '';
    }

    const decision = entry.decision;

    if (decision) {
      return decision.action === 'link' ? decision.targetId : decision.action;
    }

    return '';
  }

  protected targetLabel(target: ImportReconciliationTarget, labelDate: boolean, showAmount: boolean): string {
    const amount = showAmount && target.amountMinor ? this.displayMinor(target.amountMinor) : undefined;

    return rowView.targetLabel(target, this.locale, labelDate, amount);
  }

  protected targetSummary(target: ImportReconciliationTarget, row: DraftRow): string {
    const movement = this.before().movements.find(({ id }) => id === target.id)?.movement;
    const minor = target.amountMinor ?? movement?.amountMinor ?? row.original.amountMinor;
    const amount = minor ? this.displayMinor(minor) : undefined;

    return rowView.targetSummary(target, amount, this.locale);
  }

  protected paymentAmount(total: string, settlementAmount?: string): string {
    return rowView.paymentAmount(total, settlementAmount ? this.displayMinor(settlementAmount) : undefined);
  }

  protected displayMinor(amount: string, code = this.destinationCurrency()): string {
    return code ? this.format(amount, code) : amount;
  }

  protected basis(months: string): string[] {
    return months.trim() ? months.split(',').map((month) => month.trim()) : [];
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
      : (this.accounts().find(({ id }) => id === this.account())?.currency ?? this.sharedAccount()?.account.currency);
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
    const account =
      id === 'new' ? draftAccount(this.draft())?.account : (this.sharedAccount()?.account ?? (id ? { id } : null));

    return { account: account ?? null, rows: this.draft().rows.map(importRowFromDraft), budgets: [] };
  }
}
