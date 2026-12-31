import {
  Component,
  DestroyRef,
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
  LedgerMovementLimit,
  validateImportReconciliation,
  type FinalizedImportReconciliationPlan,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type Ledger,
} from '@nive/finance';
import { Button, Heading } from '@nive/web-angular/ui';

import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { ImportAccount, type ReviewedImportAccount } from '../import-account/import-account';
import { importAccountRetryMessage, importCapacityMessage } from '../ledger-changes';

export type ApprovedImport = { plan: FinalizedImportReconciliationPlan; accountIds: (string | null)[] };

@Component({
  selector: 'app-import-review',
  imports: [ImportAccount, Button, Heading],
  template: `
    <section class="space-y-4">
      <h2 appUI uiSize="md" i18n="@@importHeading">Review import and budget</h2>

      @for (group of batch().groups; track group; let i = $index) {
        <app-import-account
          class="block"
          [group]="group"
          [request]="batch().requestId"
          [options]="optionsByGroup()[i]"
          [before]="before()"
          [batch]="batchContexts()[i]"
          [busy]="busy() || validating()"
          (reviewed)="record(i, $event)"
        />
      }

      @if (reviewError(); as message) {
        <p role="alert">{{ message }}</p>
      } @else if (invalid() === 'payment') {
        <p role="alert" i18n="@@importPaymentSelectionInvalid">
          Select the matching invoices and keep payments within each invoice balance.
        </p>
      } @else if (invalid()) {
        <p role="alert" i18n="@@importBatchInvalid">
          Check the row choices across the batch. Use one group per statement account and one link per movement or
          transfer side.
        </p>
      }

      <div class="flex flex-wrap gap-2 max-sm:ui-stacked-actions">
        <button
          appUI
          uiBusyDelay="300"
          [uiBusy]="validating() || busy()"
          type="button"
          [disabled]="!(validating() || busy()) && (busy() || validating() || !complete())"
          (click)="approve($event)"
          i18n="@@importApprove"
        >
          Approve and save import
        </button>

        <button
          appUI
          variant="secondary"
          type="button"
          [disabled]="busy() || validating()"
          (click)="reject($event)"
          i18n="@@personalReject"
        >
          Reject plan
        </button>
      </div>
    </section>
  `,
})
export class ImportReview {
  private readonly destroy = inject(DestroyRef);

  private readonly accounts = viewChildren(ImportAccount);

  private readonly saveFeedback = injectFinanceSaveFeedback('personal');

  readonly batch = input.required<ImportBatch>();
  protected readonly plans = linkedSignal(() => this.batch().groups.map((): ReviewedImportAccount | null => null));
  protected readonly invalid = signal<false | 'payment' | 'general'>(false);
  protected readonly reviewError = signal('');
  protected readonly validating = signal(false);

  protected readonly classification = resource({
    params: () => {
      const batch = this.batch();
      const accounts = this.accounts();

      if (batch.groups.length < 2 || accounts.length !== batch.groups.length) {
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
  readonly busy = input(false);
  readonly approved = output<ApprovedImport>();
  readonly rejected = output<void>();

  protected record(index: number, plan: ReviewedImportAccount | null): void {
    this.plans.update((plans) => plans.map((item, i) => (i === index ? plan : item)));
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
        batch: { requestId: this.batch().requestId, groups: plans.map(({ group }) => group) },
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
        applyImportDecisions(this.before(), plan, accountIds);
      }

      this.approved.emit({ plan, accountIds });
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
