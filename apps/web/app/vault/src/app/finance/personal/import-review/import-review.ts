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
  LedgerMovementLimit,
  importDebtPaymentContext,
  reviewImportDebtPayments,
  validateImportReconciliation,
  type FinalizedImportReconciliationPlan,
  type ImportBatch,
  type ImportReconciliationRowOptions,
  type Ledger,
} from '@nive/finance';
import { Button, Heading } from '@nive/web-angular/ui';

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

@Component({
  selector: 'app-import-review',
  imports: [ImportAccount, Button, Heading, LedgerMoney],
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

      @if (debtPaymentReview(); as review) {
        <section class="space-y-3 rounded-xl border border-zinc-300 p-4 dark:border-zinc-700">
          <label class="flex min-h-11 cursor-pointer items-start gap-3 py-2">
            <input
              #preserve
              type="checkbox"
              class="mt-1 size-4 shrink-0 accent-(--nive-brand) ui-focus-ring"
              aria-describedby="import-preserve-payments-help"
              [checked]="paymentsInCurrentBalance()"
              [disabled]="busy() || validating()"
              (change)="paymentsInCurrentBalance.set(preserve.checked)"
            />

            <span class="font-semibold" i18n="@@importKeepDebtPaymentBalances">
              These payments are already in today's balance
            </span>
          </label>

          <p id="import-preserve-payments-help" class="text-sm" i18n="@@importKeepDebtPaymentBalancesHelp">
            They’re saved in your history and today’s balances don’t change.
          </p>

          <div aria-live="polite" class="space-y-3">
            @if (paymentsInCurrentBalance()) {
              @if (review.accounts.length) {
                <ul
                  role="list"
                  class="divide-y divide-zinc-300 border-y border-zinc-300 dark:divide-zinc-700 dark:border-zinc-700"
                >
                  @for (account of review.accounts; track account.id) {
                    <li class="grid gap-0.5 py-2.5 wrap-anywhere">
                      <p class="font-semibold">{{ account.name }}</p>

                      @switch (account.balanceKind) {
                        @case ('owed') {
                          <p i18n="@@importDebtStillOwe">You still owe {{ account.balance }}</p>
                        }
                        @case ('funds') {
                          <p i18n="@@importDebtStillHave">You still have {{ account.balance }}</p>
                        }
                        @default {
                          <p i18n="@@importDebtSameBalance">Your balance stays at {{ account.balance }}</p>
                        }
                      }

                      @let total = account.totalMinor | ledgerMoney: account.currency : review.currencyDisplay;
                      @if (account.count === 1) {
                        <p class="text-sm" i18n="@@importDebtOnePayment">1 payment · {{ total }}</p>
                      } @else {
                        <p class="text-sm" i18n="@@importDebtPaymentCount">
                          {{ account.count }} payments · {{ total }}
                        </p>
                      }
                    </li>
                  }
                </ul>

                @if (review.everyOpeningChanges) {
                  <p class="text-sm" i18n="@@importDebtAdjustsOpening">Nive adjusts each account’s starting balance.</p>
                } @else if (review.someOpeningChanges) {
                  <p class="text-sm" i18n="@@importDebtAdjustsSomeOpenings">
                    Nive adjusts starting balances where needed.
                  </p>
                }
              } @else {
                <p i18n="@@importNoEligibleDebtPayments">None of the selected payments keep today’s balances.</p>
              }

              <div class="space-y-1 text-sm">
                @if (review.other) {
                  <p i18n="@@importOtherRowsUsual">Other rows can change your balances.</p>
                }

                @if (review.currentMonth) {
                  <p i18n="@@importDebtCurrentMonth">This month’s payments count toward your progress.</p>
                }

                @if (review.accounts.length) {
                  <p i18n="@@importDebtEditChangesBalance">
                    Editing or voiding these payments later can change your balances.
                  </p>
                }
              </div>
            }

            @if (review.future) {
              <p class="text-sm" i18n="@@importDebtFuturePayments">
                Future payments affect your balances on their dates.
              </p>
            }
          </div>
        </section>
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
  private readonly locale = inject(LOCALE_ID);
  private readonly today = inject(LedgerDay).today;

  private readonly accounts = viewChildren(ImportAccount);

  private readonly saveFeedback = injectFinanceSaveFeedback('personal');

  readonly batch = input.required<ImportBatch>();
  protected readonly plans = linkedSignal(() => this.batch().groups.map((): ReviewedImportAccount | null => null));
  protected readonly invalid = signal<false | 'payment' | 'general'>(false);
  protected readonly reviewError = signal('');
  protected readonly validating = signal(false);
  protected readonly paymentsInCurrentBalance = linkedSignal({
    source: () => this.batch(),
    computation: () => false,
  });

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

  readonly busy = input(false);
  readonly approved = output<ApprovedImport>();
  readonly rejected = output<void>();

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
