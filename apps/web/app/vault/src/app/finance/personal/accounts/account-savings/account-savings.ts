import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { FormField, form, maxLength, required, type SchemaFn } from '@angular/forms/signals';
import {
  accountSavings,
  accountValuation,
  parseMoney,
  previousValuationMinor,
  savingsGoalInput,
  type FinanceOperation,
  type Ledger,
} from '@nive/finance';
import { Button, Field, Heading, Input, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';

import { injectFinanceSaveFeedback } from '../../../finance-save-notice';
import { type CommitLedgerChange, LedgerChanges, ledgerChangeError } from '../../ledger-changes';
import { LedgerConfirmation } from '../../ledger-confirmation';
import { LedgerStore } from '../../ledger-store';
import {
  LedgerDate,
  LedgerMoney,
  formatLedgerDate,
  formatLedgerMoney,
  localDate,
  type LedgerCurrencyDisplay,
} from '../../ledger-view';

type ValuationDraft = { value: string; date: string };
type GoalDraft = { name: string; target: string; startDate: string; targetDate: string };

const valuationForm: SchemaFn<ValuationDraft> = (path) => {
  required(path.value);
  required(path.date);
  maxLength(path.value, 23);
};

const goalForm: SchemaFn<GoalDraft> = (path) => {
  required(path.name);
  maxLength(path.name, 80);
  required(path.target);
  maxLength(path.target, 23);
  required(path.startDate);
  required(path.targetDate);
};

@Component({
  selector: 'app-account-savings',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NgTemplateOutlet,
    ActionRow,
    Button,
    Field,
    FormField,
    Heading,
    Input,
    Text,
    LedgerConfirmation,
    LedgerDate,
    LedgerMoney,
    NavigationHeading,
  ],
  templateUrl: './account-savings.html',
})
export class AccountSavings {
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly locale = inject(LOCALE_ID);

  private readonly valuationDraft = signal<ValuationDraft>({ value: '', date: localDate() });
  private readonly goalDraft = signal<GoalDraft>({ name: '', target: '', startDate: localDate(), targetDate: '' });

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => Boolean(this.store.ledger()));

  protected readonly confirmation = viewChild(LedgerConfirmation);

  protected readonly valuationErrors = signal<{ value?: string; date?: string }>({});
  protected readonly goalErrors = signal<{ name?: string; target?: string; startDate?: string; targetDate?: string }>(
    {},
  );
  protected readonly saveError = signal('');
  protected readonly saved = signal<'record_valuation' | 'add_goal' | null>(null);

  protected readonly valuation = form(this.valuationDraft, valuationForm);
  protected readonly goal = form(this.goalDraft, goalForm);

  readonly through = input<string>();

  readonly account = input.required<Pick<Ledger['accounts'][number], 'id' | 'name' | 'currency' | 'archived'>>();

  protected readonly data = computed(() => {
    const ledger = this.store.ledger();

    return ledger && accountSavings(ledger, this.account().id, this.through());
  });
  protected readonly latest = computed(() => this.data()?.valuations.at(-1));
  protected readonly prefix = computed(() => `personal-savings-${this.account().id}`);

  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly currencyDisplay = input<LedgerCurrencyDisplay>('own', { alias: 'currency-display' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly showValuation = input(true, { alias: 'show-valuation' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly showGoals = input(true, { alias: 'show-goals' });
  // eslint-disable-next-line @angular-eslint/no-input-rename -- Template inputs use kebab-case.
  readonly pageTitle = input('', { alias: 'page-title' });
  readonly editable = input.required<boolean>();

  protected async saveValuation(event: Event): Promise<void> {
    event.preventDefault();
    this.saveError.set('');

    const { date, value } = this.valuationDraft();
    const parsed = accountValuation.safeParse({
      accountId: this.account().id,
      date,
      valueMinor: this.minorUnits(value),
    });

    this.valuationErrors.set({});

    if (!parsed.success) {
      const paths = parsed.error.issues.map(({ path }) => path[0]);

      this.valuationErrors.set({
        value: paths.includes('valueMinor')
          ? $localize`:@@personalValuationAmountError:Enter a valid account value for this currency.`
          : undefined,
        date: paths.includes('date') ? $localize`:@@personalInvalidDate:Enter a valid date.` : undefined,
      });

      return;
    }

    const ledger = this.store.ledger();

    if (!ledger) {
      return;
    }

    const saved = await this.save({
      kind: 'record_valuation',
      valuation: parsed.data,
      expectedPreviousMinor: previousValuationMinor(ledger, parsed.data),
    });

    if (saved) {
      this.valuation().reset({ date, value: '' });
    }
  }

  protected async saveGoal(event: Event): Promise<void> {
    event.preventDefault();
    this.saveError.set('');

    const { name, target, startDate, targetDate } = this.goalDraft();
    const { id, currency } = this.account();
    const parsed = savingsGoalInput.safeParse({
      accountId: id,
      currency,
      name,
      targetMinor: this.minorUnits(target),
      startDate,
      targetDate,
    });

    this.goalErrors.set({});

    if (!parsed.success) {
      const paths = parsed.error.issues.map(({ path }) => path[0]);
      const invalidDate = $localize`:@@personalInvalidDate:Enter a valid date.`;

      this.goalErrors.set({
        name: paths.includes('name')
          ? $localize`:@@personalGoalNameError:Enter a goal name of up to 80 characters.`
          : undefined,
        target: paths.includes('targetMinor')
          ? $localize`:@@personalInvalidAmount:Enter a positive amount for this currency.`
          : undefined,
        startDate: paths.includes('startDate') ? invalidDate : undefined,
        targetDate: paths.includes('targetDate') ? invalidDate : undefined,
      });

      return;
    }

    if (targetDate < startDate) {
      this.goalErrors.set({
        targetDate: $localize`:@@personalGoalDateOrder:Choose a goal date on or after the start date.`,
      });

      return;
    }

    const saved = await this.save({ kind: 'add_goal', goal: parsed.data });

    if (saved) {
      this.goal().reset({ name: '', target: '', startDate: localDate(), targetDate: '' });
    }
  }

  private minorUnits(amount: string): string | undefined {
    try {
      return parseMoney(amount.trim(), this.account().currency);
    } catch {
      return undefined;
    }
  }

  private async save(
    operation: Extract<FinanceOperation, { kind: 'record_valuation' | 'add_goal' }>,
  ): Promise<boolean> {
    if (!this.editable()) {
      return false;
    }

    this.saveError.set('');
    this.saved.set(null);

    const feedback = this.saveFeedback();

    try {
      const result = await this.changes.save(
        operation,
        (_before, _after, commit) => this.review(operation, commit),
        feedback.beforeWrite,
      );

      this.saved.set(result ? operation.kind : null);

      return Boolean(result);
    } catch (error) {
      feedback.reportFailure(() => this.saveError.set(ledgerChangeError(error)));

      return false;
    }
  }

  private review(
    operation: Extract<FinanceOperation, { kind: 'record_valuation' | 'add_goal' }>,
    commit: CommitLedgerChange,
  ) {
    const confirmation = this.confirmation()!;
    const account = this.account();
    const money = (minor: string) => formatLedgerMoney(minor, account.currency, this.locale, 'code', true);
    const date = (value: string) => formatLedgerDate(value, this.locale);

    if (operation.kind === 'record_valuation') {
      const { valuation, expectedPreviousMinor } = operation;
      const lines = [
        $localize`:@@personalValuationReview:${account.name}:account: · ${date(valuation.date)}:date: · ${money(valuation.valueMinor)}:value:`,
        expectedPreviousMinor == null
          ? $localize`:@@personalValuationFirstForDate:There is no saved value for this date.`
          : $localize`:@@personalValuationReplace:Replaces the previous value of ${money(expectedPreviousMinor)}:value: for this date.`,
      ];

      return confirmation.request(
        {
          title: $localize`:@@personalValuationReviewTitle:Save this account value?`,
          lines,
          action: $localize`:@@personalValuationSave:Save account value`,
        },
        commit,
      );
    }

    const goal = operation.goal;

    return confirmation.request(
      {
        title: $localize`:@@personalGoalReviewTitle:Create this goal?`,
        lines: [
          $localize`:@@personalGoalReview:${goal.name}:goal: · ${account.name}:account: · ${money(goal.targetMinor)}:target:`,
          $localize`:@@personalGoalReviewDates:Starts ${date(goal.startDate)}:start: · Due ${date(goal.targetDate)}:target:`,
        ],
        action: $localize`:@@personalGoalCreate:Create goal`,
      },
      commit,
    );
  }
}
