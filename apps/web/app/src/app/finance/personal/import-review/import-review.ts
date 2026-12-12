import { Component, computed, input, linkedSignal, output, signal } from '@angular/core';
import {
  validateImportReconciliation,
  type FinalizedImportReconciliationPlan,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type Ledger,
} from '@nive/finance';

import { Button, Heading } from '../../../ui';
import { ImportAccount, type ReviewedImportAccount } from '../import-account/import-account';

export type ApprovedImport = { plan: FinalizedImportReconciliationPlan; accountIds: (string | null)[] };

@Component({
  selector: 'app-import-review',
  imports: [ImportAccount, Button, Heading],
  template: `
    <section class="space-y-4">
      <h2 appUI uiSize="md" i18n="@@importHeading">Review import and budget plan</h2>

      @for (group of batch().groups; track group; let i = $index) {
        <app-import-account
          [group]="group"
          [request]="batch().requestId"
          [options]="optionsByGroup()[i]"
          [before]="before()"
          [busy]="busy() || validating()"
          (reviewed)="record(i, $event)"
        />
      }

      @if (invalid()) {
        <p role="alert" i18n="@@importBatchInvalid">
          Check the row choices across the batch. Use each destination account and each link target only once.
        </p>
      }

      <button
        appUI
        type="button"
        [disabled]="busy() || validating() || !complete()"
        (click)="approve($event)"
        i18n="@@importApprove"
      >
        Approve and save batch
      </button>

      <button
        appUI
        variant="secondary"
        type="button"
        [disabled]="busy() || validating()"
        (click)="reject($event)"
        i18n="@@personalReject"
      >
        Reject proposal
      </button>
    </section>
  `,
})
export class ImportReview {
  readonly batch = input.required<ImportBatch>();
  protected readonly plans = linkedSignal(() => this.batch().groups.map((): ReviewedImportAccount | null => null));
  protected readonly invalid = signal(false);
  protected readonly validating = signal(false);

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

      if (this.plans() === pending) {
        this.approved.emit({ plan, accountIds });
      }
    } catch {
      this.invalid.set(true);
    } finally {
      this.validating.set(false);
    }
  }
}
