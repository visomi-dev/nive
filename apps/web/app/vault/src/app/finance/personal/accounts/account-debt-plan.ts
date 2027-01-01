import { ChangeDetectionStrategy, Component, computed, inject, input, signal, viewChild } from '@angular/core';
import {
  budgetPeriodContaining,
  debtPlanInput,
  nextBudgetPeriod,
  parseMoney,
  proposeDebtPlan,
  type Ledger,
} from '@nive/finance';
import { Button, Field, Heading, Input, Select, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { debtPlanFragment, LedgerDate, LedgerMoney, type LedgerCurrencyDisplay } from '../ledger-view';

@Component({
  selector: 'app-account-debt-plan',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Button,
    Field,
    Heading,
    Input,
    LedgerConfirmation,
    LedgerDate,
    LedgerMoney,
    NavigationHeading,
    Select,
    Text,
  ],
  templateUrl: './account-debt-plan.html',
})
export class AccountDebtPlan {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly today = inject(LedgerDay).today;

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => Boolean(this.store.ledger()));

  protected readonly reviewing = signal(false);
  protected readonly feedback = signal('');
  protected readonly approved = signal(false);

  readonly account = input.required<Pick<Ledger['accounts'][number], 'id' | 'name' | 'currency'>>();

  protected readonly anchor = computed(() => debtPlanFragment(this.account().id));
  protected readonly earliestMonth = computed(() =>
    nextBudgetPeriod(budgetPeriodContaining('monthly', this.today())).start.slice(0, 7),
  );

  protected readonly saving = this.changes.busy;
  protected readonly preview = signal<Awaited<ReturnType<typeof proposeDebtPlan>> | null>(null);

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });
  readonly editable = input.required<boolean>();

  protected clearPreview(): void {
    this.preview.set(null);
    this.feedback.set('');
    this.approved.set(false);
  }

  protected async review(event: Event, form: HTMLFormElement): Promise<void> {
    event.preventDefault();

    const ledger = this.store.ledger();

    if (!ledger || this.reviewing() || this.saving() || !this.editable()) {
      return;
    }

    this.clearPreview();
    const fields = new FormData(form);
    const currency = this.account().currency;

    this.reviewing.set(true);

    try {
      const terms = debtPlanInput.parse({
        currency,
        monthlyCapMinor: parseMoney(String(fields.get('cap')).trim(), currency),
        startMonth: fields.get('startMonth'),
        strategy: fields.get('strategy'),
      });
      const result = await proposeDebtPlan(ledger, terms, this.today());

      this.preview.set(result);
    } catch {
      this.feedback.set(
        $localize`:@@personalDebtPlanInvalid:Enter a monthly amount above zero and choose a future start month. Check that you owe money in this currency.`,
      );
    } finally {
      this.reviewing.set(false);
    }
  }

  protected async approve(): Promise<void> {
    const result = this.preview();

    if (!result?.proposal || !this.editable() || this.saving()) {
      return;
    }

    this.feedback.set('');
    const { snapshot } = result.proposal;
    const feedback = this.saveFeedback();

    try {
      const saved = await this.changes.save(
        { kind: 'approve_debt_plan', proposal: result.proposal },
        (_before, _after, commit) =>
          this.confirmation().request(
            {
              title: $localize`:@@personalDebtPlanApproveTitle:Approve this payment plan?`,
              lines: [
                $localize`:@@personalDebtPlanApproveScope:Applies to all included debts in ${snapshot.currency}:currency: starting ${snapshot.startMonth}:month:.`,
              ],
              action: $localize`:@@personalDebtPlanApprove:Approve plan`,
            },
            commit,
          ),
        feedback.beforeWrite,
      );

      if (saved) {
        this.preview.set(null);
        this.approved.set(true);
      }
    } catch (error) {
      feedback.reportFailure(() => {
        this.feedback.set(ledgerChangeError(error));
        this.preview.set(null);
      });
    }
  }
}
