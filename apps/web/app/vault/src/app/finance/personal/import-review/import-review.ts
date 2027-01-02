import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  LOCALE_ID,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  resource,
  signal,
  viewChildren,
} from '@angular/core';
import {
  applyImportDecisions,
  classifyImportReconciliation,
  importDebtPaymentContext,
  LedgerMovementLimit,
  reviewImportDebtPayments,
  validateImportReconciliation,
  type FinalizedImportReconciliationPlan,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type Ledger,
} from '@nive/finance';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Link } from '@nive/web-angular/ui';

import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { ImportAccount, type ReviewedImportAccount } from '../import-account/import-account';
import { LedgerDay } from '../ledger-day';
import { formatLedgerMoney, ledgerCurrencyDisplay, LedgerMoney } from '../ledger-view';
import { importAccountRetryMessage, importCapacityMessage } from '../ledger-changes';

export type ApprovedImport = {
  plan: FinalizedImportReconciliationPlan;
  accountIds: (string | null)[];
  balanceDate?: string;
};

type InvoicePosition = { group: number; row: number };

@Component({
  selector: 'app-import-review',
  imports: [ImportAccount, Button, Link, NavigationHeading, NgTemplateOutlet, WorkspaceBackLink, LedgerMoney],
  templateUrl: './import-review.html',
})
export class ImportReview {
  private readonly destroy = inject(DestroyRef);
  private readonly locale = inject(LOCALE_ID);
  private readonly today = inject(LedgerDay).today;

  private readonly accounts = viewChildren(ImportAccount);

  readonly batch = input.required<ImportBatch>();

  private readonly step = linkedSignal((): InvoicePosition | 'statements' | 'final' | null => {
    this.batch();

    return null;
  });

  private readonly saveFeedback = injectFinanceSaveFeedback('personal');

  protected readonly plans = linkedSignal(() => this.batch().groups.map((): ReviewedImportAccount | null => null));
  protected readonly invalid = signal<false | 'payment' | 'general'>(false);
  protected readonly reviewError = signal('');
  protected readonly validating = signal(false);
  protected readonly preparing = signal(false);
  protected readonly returnToFinal = signal(false);
  protected readonly paymentsInCurrentBalance = linkedSignal({
    source: () => this.batch(),
    computation: () => false,
  });

  protected readonly invoices = computed(() => {
    const editors = this.accounts();

    return this.batch().groups.flatMap(({ rows }, group) => {
      const editor = editors[group];
      const invoices = editor?.initialized()
        ? editor.invoices()
        : rows.flatMap(({ source }, row) => (source.format === 'cfdi' ? [row] : []));

      return invoices.map((row) => ({ group, row }));
    });
  });
  protected readonly statementRows = computed(() =>
    this.batch().groups.reduce(
      (count, { rows }) => count + rows.filter(({ source }) => source.format !== 'cfdi').length,
      0,
    ),
  );
  protected readonly ready = computed(() => {
    const accounts = this.accounts();

    return accounts.length > 0 && accounts.every((account) => account.initialized() && account.classified());
  });
  protected readonly needsAccountSetup = computed(() =>
    this.accounts().some((account) => account.initialized() && account.needsAccountSetup()),
  );
  protected readonly hasListStep = computed(() => this.statementRows() > 0 || this.needsAccountSetup());
  protected readonly activeInvoice = computed(() => {
    const step = this.step();

    if (step === 'final' || step === 'statements') {
      return -1;
    }

    if (step) {
      const index = this.invoices().findIndex(({ group, row }) => group === step.group && row === step.row);

      if (index !== -1) {
        return index;
      }
    }

    return this.invoices().length ? 0 : -1;
  });
  protected readonly page = computed(() => {
    if (this.step() === 'final' || (!this.invoices().length && !this.hasListStep() && this.ready())) {
      return 'final';
    }

    return this.activeInvoice() >= 0 ? 'invoices' : 'statements';
  });
  protected readonly headingKey = computed(() => {
    const invoice = this.invoices()[this.activeInvoice()];

    return invoice ? `${invoice.group}-${invoice.row}` : this.page();
  });
  protected readonly invoiceChosen = computed(() => {
    const invoice = this.invoices()[this.activeInvoice()];

    const editor = invoice && this.accounts()[invoice.group];

    return invoice && editor?.initialized() && editor.canAdvance(invoice.row);
  });
  protected readonly savingItems = computed(() => this.accounts().some((account) => account.savingItems()));

  protected readonly classification = resource({
    params: () => {
      const batch = this.batch();
      const accounts = this.accounts();

      const initialized = accounts.length === batch.groups.length && accounts.every((account) => account.initialized());

      if (batch.groups.length < 2 || !initialized) {
        return undefined;
      }

      return {
        before: this.before(),
        batch: { ...batch, groups: accounts.map((account) => account.statementGroup()) },
        options: this.options(),
      };
    },
    loader: ({ params: { before, batch, options } }) => classifyImportReconciliation(before, batch, options),
  });
  protected readonly batchContexts = computed(() => {
    const { groups } = this.batch();

    if (groups.length === 1) {
      return [];
    }

    const plan = this.classification.hasValue() ? this.classification.value() : null;
    const error = this.classification.error();

    return groups.map((_, i) => ({ groupNumber: i + 1, plan, error }));
  });

  readonly options = input.required<ImportReconciliationRowOptions[]>();

  protected readonly optionsByGroup = computed(() =>
    this.batch().groups.map((_, index) =>
      this.options()
        .filter(({ position }) => position.group === index + 1)
        .map((option) => ({ ...option, position: { ...option.position, group: 1 } })),
    ),
  );
  protected readonly complete = computed(
    () => this.plans().every((plan) => plan !== null) && this.plans().some((plan) => Boolean(plan?.accountId)),
  );

  readonly before = input.required<Ledger>();
  protected readonly debtPaymentReview = computed(() => {
    const plans = this.plans();

    if (!this.complete()) {
      return undefined;
    }

    const reviewed = plans.filter((plan) => plan !== null);
    const accountIds = reviewed.map(({ accountId }) => accountId);
    const plan = {
      batch: { ...this.batch(), groups: reviewed.map(({ group }) => group) },
      rows: reviewed.flatMap(({ rows }, index) =>
        rows.map((entry) => ({ ...entry, position: { ...entry.position, group: index + 1 } })),
      ),
    };
    const context = importDebtPaymentContext(this.before(), plan, accountIds, this.today());

    if (!context) {
      return undefined;
    }

    const review = reviewImportDebtPayments(context, plan, accountIds);

    if (!review.accounts.length) {
      return undefined;
    }

    const debts = new Set(context.accounts.filter(({ debt }) => debt).map(({ id }) => id));
    const currencyDisplay = ledgerCurrencyDisplay(
      this.before(),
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
          balanceKind: owed ? 'owed' : balanceKind,
          balance: formatLedgerMoney(minor, account.currency, this.locale, currencyDisplay).replace('-', '−'),
        };
      }),
    };
  });

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly fileName = input('', { alias: 'file-name' });
  readonly visible = input(true);
  readonly standalone = input(false);
  readonly importFiles = output<void>();
  readonly busy = input(false);
  readonly approved = output<ApprovedImport>();
  readonly rejected = output<void>();

  protected stepLabel(index: number, total: number): string {
    return $localize`:@@importInvoiceProgress:Invoice ${index}:INDEX: of ${total}:TOTAL:`;
  }

  protected statementCount(count: number): string {
    return count === 1
      ? $localize`:@@importStatementOne:1 transaction`
      : $localize`:@@importStatementRows:${count}:COUNT: transactions`;
  }

  protected groupNeedsAccountSetup(group: number): boolean {
    const account = this.accounts()[group];

    return Boolean(account?.initialized() && account.needsAccountSetup());
  }

  protected invoiceForGroup(group: number): number | null {
    const invoice = this.invoices()[this.activeInvoice()];

    return invoice?.group === group ? invoice.row : null;
  }

  protected showGroup(group: number): boolean {
    switch (this.page()) {
      case 'invoices':
        return this.invoiceForGroup(group) !== null;
      case 'statements':
        return (
          this.batch().groups[group].rows.some(({ source }) => source.format !== 'cfdi') ||
          this.groupNeedsAccountSetup(group)
        );
      default:
        return true;
    }
  }

  protected showFiles(event: Event): void {
    event.preventDefault();

    if (!this.validating() && !this.preparing()) {
      this.importFiles.emit();
    }
  }

  protected previousInvoice(): void {
    const index = this.activeInvoice();

    this.step.set(this.invoices()[index < 0 ? this.invoices().length - 1 : index - 1]);
  }

  protected change(group: number, row: number): void {
    this.accounts()[group].edit();
    this.returnToFinal.set(row >= 0);
    this.step.set(row >= 0 ? { group, row } : 'statements');
  }

  protected async advance(event: Event): Promise<void> {
    const index = this.activeInvoice();
    const invoice = this.invoices()[index];

    if (
      !event.isTrusted ||
      !invoice ||
      this.busy() ||
      this.preparing() ||
      !this.invoiceChosen() ||
      !this.accounts()[invoice.group].checkEditor()
    ) {
      return;
    }

    const next = this.invoices()[index + 1];

    if (this.returnToFinal() || (!next && !this.hasListStep())) {
      await this.reviewAll(event);
    } else {
      this.step.set(next ?? 'statements');
    }
  }

  protected async reviewAll(event: Event): Promise<void> {
    if (!event.isTrusted || this.busy() || this.preparing() || !this.ready()) {
      return;
    }

    const editors = this.accounts();
    const missing = this.invoices().find(({ group, row }) => !editors[group].canAdvance(row));

    if (missing) {
      this.step.set(missing);

      return;
    }

    this.preparing.set(true);

    try {
      for (const [group, account] of editors.entries()) {
        const reviewed = await account.review(event);

        if (reviewed) {
          continue;
        }

        if (!this.showGroup(group)) {
          this.step.set(this.invoices().find((position) => position.group === group) ?? 'statements');
        }

        return;
      }

      this.returnToFinal.set(false);
      this.step.set('final');
    } finally {
      this.preparing.set(false);
    }
  }

  protected record(index: number, plan: ReviewedImportAccount | null): void {
    this.plans.update((plans) => plans.map((item, i) => (i === index ? plan : item)));

    if (!plan) {
      this.paymentsInCurrentBalance.set(false);
    }

    this.invalid.set(false);
    this.reviewError.set('');
  }

  protected reject(event: Event): void {
    if (event.isTrusted) {
      this.rejected.emit();
    }
  }

  protected async approve(event: Event): Promise<void> {
    if (!event.isTrusted || this.busy() || this.validating() || !this.complete()) {
      return;
    }

    const pending = this.plans();
    const balanceDate = this.paymentsInCurrentBalance() && this.debtPaymentReview() ? this.today() : undefined;
    const plans = pending.filter((plan) => plan !== null);
    const feedback = this.saveFeedback(() => this.plans() === pending);

    this.invalid.set(false);
    this.reviewError.set('');
    this.validating.set(true);

    try {
      const accountIds = plans.map(({ accountId }) => accountId);
      const destinations = accountIds.filter((id) => id !== null);

      if (new Set(destinations).size !== destinations.length) {
        throw new Error('account_conflict');
      }

      const plan = await validateImportReconciliation(this.before(), {
        version: 1,
        batch: {
          requestId: this.batch().requestId,
          ...(balanceDate && { paymentsInCurrentBalance: true }),
          groups: plans.map(({ group }) => group),
        },
        rowOptions: this.options(),
        rows: plans.flatMap(({ rows }, index) =>
          rows.map((entry) => ({ ...entry, position: { ...entry.position, group: index + 1 } })),
        ),
      });

      if (this.destroy.destroyed || this.plans() !== pending) {
        feedback.reportFailure();

        return;
      }

      if (plans.length > 1) {
        applyImportDecisions(this.before(), plan, accountIds, balanceDate);
      }

      this.approved.emit({ plan, accountIds, balanceDate });
    } catch (error) {
      feedback.reportFailure(() => {
        const message =
          error instanceof LedgerMovementLimit
            ? importCapacityMessage(this.before())
            : importAccountRetryMessage(error);

        if (message) {
          this.reviewError.set(message);
        } else {
          this.invalid.set(
            error instanceof Error && error.message === 'cfdi_payment_selection_invalid' ? 'payment' : 'general',
          );
        }
      });
    } finally {
      this.validating.set(false);
    }
  }
}
