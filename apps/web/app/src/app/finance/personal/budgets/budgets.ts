import {
  ChangeDetectionStrategy,
  DestroyRef,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  resource,
  signal,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import {
  budgetKindFor,
  budgetLinePeriod,
  budgetPeriodContaining,
  budgetPeriodKind,
  budgetViewForPeriod,
  categoryMovements,
  categorySpending,
  formatMoney,
  ledgerLabel,
  nextBudgetPeriod,
  parseMoney,
  positiveMinor,
  previousBudgetPeriod,
  proposeCarryovers,
  type BudgetPeriod,
  type CarryoverProposal,
  type FinanceOperation,
  type Ledger,
} from '@nive/finance';

import { activityFailure, BrowserTelemetry } from '../../../observability/browser-telemetry';
import { NavigationHeading } from '../../../shared/navigation-heading';
import { VaultWorkspace } from '../../../db/vault-workspace';
import { Button, Card, Field, Heading, Input, Select, Text } from '../../../ui';
import { LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerDay } from '../ledger-day';
import { LedgerStore } from '../ledger-store';
import { LedgerDate, LedgerMoney, formatLedgerDate, formatLedgerMoney } from '../ledger-view';

type BudgetRow = ReturnType<typeof budgetViewForPeriod>['budgets'][number];
const emptyDraft = { accountId: '', category: '', amount: '' };

@Component({
  selector: 'app-personal-budgets',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NavigationHeading,
    Button,
    Card,
    Field,
    Heading,
    Input,
    Select,
    Text,
    LedgerConfirmation,
    LedgerDate,
    LedgerMoney,
  ],
  templateUrl: './budgets.html',
})
export class Budgets {
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });
  private readonly destroyRef = inject(DestroyRef);
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);
  private readonly locale = inject(LOCALE_ID);
  private readonly today = inject(LedgerDay).today;

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly focusTarget = signal<'heading' | 'amount' | null>(null);

  readonly importedPeriod = input<BudgetPeriod | null>(null, { alias: 'imported-period' });

  private readonly anchor = linkedSignal(() => this.importedPeriod()?.start ?? '');

  private readonly heading = viewChild.required<ElementRef<HTMLHeadingElement>>('heading');
  private readonly amountInput = viewChild<ElementRef<HTMLInputElement>>('amountInput');
  private readonly dismissed = signal<ReadonlySet<string>>(new Set());
  private readonly proposals = resource({
    params: () => {
      const ledger = this.store.ledger();

      return ledger ? { ledger, date: this.today() } : undefined;
    },
    loader: ({ params }) => proposeCarryovers(params.ledger, params.date),
  });
  private readonly initialKind = this.savedPeriodKind();

  private editTiming?: ReturnType<BrowserTelemetry['productPhase']>;

  private readonly cancelEdit = this.destroyRef.onDestroy(() => this.editTiming?.('cancelled'));

  protected readonly kind = linkedSignal(() => this.importedPeriod()?.kind ?? this.initialKind);
  protected readonly formTarget = signal<{ period: BudgetPeriod; editing: boolean } | null>(null);
  protected readonly draft = signal(emptyDraft);
  protected readonly feedback = signal('');
  protected readonly error = signal('');
  protected readonly amountError = signal('');
  protected readonly categoryError = signal('');

  protected readonly editing = computed(() => this.formTarget()?.editing ?? false);
  protected readonly period = computed(() => budgetPeriodContaining(this.kind(), this.anchor() || this.today()));
  protected readonly budgetView = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? budgetViewForPeriod(ledger, this.period(), this.today()) : null;
  });
  protected readonly accounts = computed(() => this.store.ledger()?.accounts.filter(({ archived }) => !archived) ?? []);
  protected readonly canWrite = computed(() => this.workspace.canWriteObject() && !this.changes.busy());
  protected readonly pending = computed(
    () =>
      (this.proposals.hasValue() ? this.proposals.value() : undefined)?.filter(
        ({ digest }) => !this.dismissed().has(digest),
      ) ?? [],
  );
  protected readonly hasDismissed = computed(() =>
    (this.proposals.hasValue() ? this.proposals.value() : undefined)?.some(({ digest }) =>
      this.dismissed().has(digest),
    ),
  );

  protected readonly busy = this.changes.busy;
  protected readonly proposalError = this.proposals.error;
  protected readonly ledger = this.store.ledger;
  protected readonly evidence = categoryMovements;
  protected readonly spending = categorySpending;

  protected chooseKind(value: string): void {
    this.kind.set(budgetPeriodKind.parse(value));
    this.resetForm();
  }

  protected move(direction: 'previous' | 'next'): void {
    const step = direction === 'previous' ? previousBudgetPeriod : nextBudgetPeriod;

    this.anchor.set(step(this.period()).start);
    this.resetForm();
  }

  protected edit(row: BudgetRow): void {
    this.resetForm();
    this.openEditor();
    this.formTarget.set({ period: row.period, editing: true });
    this.draft.set({
      accountId: row.accountId,
      category: row.category,
      amount: row.budget ? formatMoney(row.plannedMinor, row.currency) : '',
    });

    this.focusTarget.set('amount');
  }

  protected cancel(): void {
    this.resetForm();
    this.focusTarget.set('heading');
  }

  protected setDraft(field: keyof typeof emptyDraft, value: string): void {
    if (!this.formTarget()) {
      this.openEditor();
    }

    this.formTarget.update((target) => target ?? { period: this.period(), editing: false });
    this.draft.update((draft) => ({ ...draft, [field]: value }));

    if (field === 'amount') {
      this.amountError.set('');
    } else {
      this.categoryError.set('');
    }
  }

  protected async save(event: Event): Promise<void> {
    event.preventDefault();

    const ledger = this.store.ledger();
    const draft = this.draft();
    const account = this.accounts().find(({ id }) => id === draft.accountId);
    const target = this.formTarget();

    if (!ledger || !account || !target || !this.canWrite()) {
      return;
    }

    const timing = this.telemetry?.productPhase('budget', 'save');

    this.clearMessages();
    const operation = this.budgetOperation(ledger, account, target.period);

    if (!operation) {
      timing?.('error');

      return;
    }

    this.closeEditor('success');

    try {
      const saved = await this.changes.save(operation);

      if (!saved) {
        timing?.('cancelled');

        return;
      }

      timing?.('success', true);

      // Changing the form's target also replaces the draft.
      if (this.draft() === draft) {
        this.resetForm();

        if (target.editing) {
          this.focusTarget.set('heading');
        }
      }

      this.feedback.set($localize`:@@budgetSaved:Budget saved.`);
    } catch (error) {
      timing?.(activityFailure(error));
      this.error.set(ledgerChangeError(error));
    }
  }

  protected async approve(proposal: CarryoverProposal): Promise<void> {
    if (!this.canWrite()) {
      return;
    }

    this.clearMessages();

    try {
      const saved = await this.changes.save({ kind: 'apply_carryover', proposal }, (_before, _after, commit) =>
        this.confirmation().request(
          {
            title: $localize`:@@budgetCarryoverConfirmTitle:Approve carryover?`,
            lines: [this.explanation(proposal)],
            action: $localize`:@@budgetCarryoverConfirmAction:Apply carryover`,
          },
          commit,
        ),
      );

      if (saved) {
        this.feedback.set($localize`:@@budgetCarryoverApplied:Carryover applied.`);
        this.focusTarget.set('heading');
      }
    } catch (error) {
      this.error.set(ledgerChangeError(error));
    }
  }

  protected dismiss(proposal: CarryoverProposal): void {
    this.dismissed.update((values) => new Set([...values, proposal.digest]));
    this.clearMessages();
    this.feedback.set($localize`:@@budgetCarryoverDismissed:Carryover proposal dismissed.`);
    this.focusTarget.set('heading');
  }

  protected showDismissed(): void {
    this.dismissed.set(new Set());
    this.clearMessages();
    this.focusTarget.set('heading');
  }

  protected explanation(line: CarryoverProposal): string {
    const money = (amount: string) => formatLedgerMoney(amount, line.currency, this.locale);
    const start = (period: BudgetPeriod) => formatLedgerDate(period.start, this.locale);
    const end = (period: BudgetPeriod) => formatLedgerDate(period.end, this.locale);

    return $localize`:@@budgetCarryoverExplanation:${line.accountName}:account: · ${line.category}:category:. For ${start(line.source)}:sourceStart: to ${end(line.source)}:sourceEnd:, planned ${money(line.plannedMinor)}:planned: plus incoming carryover ${money(line.carryoverMinor)}:incoming: minus spent ${money(line.spentMinor)}:spent: equals ${money(line.availableMinor)}:available: carried to ${start(line.destination)}:targetStart: to ${end(line.destination)}:targetEnd:.`;
  }

  protected kindLabel(kind: BudgetPeriod['kind']): string {
    switch (kind) {
      case 'weekly':
        return $localize`:@@budgetWeekly:Weekly`;
      case 'biweekly':
        return $localize`:@@budgetBiweekly:Biweekly`;
      case 'monthly':
        return $localize`:@@budgetMonthly:Monthly`;
    }
  }

  protected debtPaymentTitle(accountName: string): string {
    return $localize`:@@budgetDebtPaymentTitle:Debt payment for ${accountName}:account:`;
  }

  protected goalContributionTitle(goalName: string): string {
    return $localize`:@@budgetGoalContributionTitle:Contribution for ${goalName}:goal:`;
  }

  private budgetOperation(
    ledger: Ledger,
    account: Ledger['accounts'][number],
    period: BudgetPeriod,
  ): Extract<FinanceOperation, { kind: 'set_budget' }> | undefined {
    const draft = this.draft();
    const category = ledgerLabel.safeParse(draft.category);

    if (!category.success) {
      this.categoryError.set($localize`:@@budgetCategoryRequired:Enter a budget category.`);

      return;
    }

    const existingKind = budgetKindFor(ledger, account.id, category.data);

    if (existingKind && existingKind !== period.kind) {
      this.categoryError.set(
        $localize`:@@budgetPeriodConflict:This account and category already use a ${this.kindLabel(existingKind)}:periodKind: budget. Select that period kind to continue.`,
      );

      return;
    }

    let limitMinor: string;

    try {
      limitMinor = positiveMinor.parse(parseMoney(draft.amount.trim(), account.currency));
    } catch {
      this.amountError.set($localize`:@@budgetAmountInvalid:Enter a positive planned amount for this currency.`);

      return;
    }

    const existing = ledger.budgets.find(
      (budget) =>
        budget.accountId === account.id &&
        budget.category === category.data &&
        budgetLinePeriod(budget).start === period.start,
    );

    return {
      kind: 'set_budget',
      budget: {
        accountId: account.id,
        category: category.data,
        periodKind: period.kind,
        periodStart: period.start,
        limitMinor,
        basisMonths: existing?.basisMonths ?? [],
      },
    };
  }

  private savedPeriodKind(): BudgetPeriod['kind'] {
    const ledger = this.store.ledger();
    const today = this.today();
    const periods = ledger?.budgets.map(budgetLinePeriod) ?? [];

    for (const { destination } of ledger?.carryovers ?? []) {
      periods.push(destination);
    }

    const currentKinds = new Set(
      periods.filter(({ start, end }) => start <= today && today <= end).map(({ kind }) => kind),
    );

    return (['monthly', 'biweekly', 'weekly'] as const).find((kind) => currentKinds.has(kind)) ?? 'monthly';
  }

  private clearMessages(): void {
    this.feedback.set('');
    this.error.set('');
    this.amountError.set('');
    this.categoryError.set('');
  }

  private openEditor(): void {
    this.telemetry?.featureOpened('budget');
    this.editTiming = this.telemetry?.productPhase('budget', 'edit');
  }

  private closeEditor(outcome: 'success' | 'cancelled'): void {
    this.editTiming?.(outcome);
    this.editTiming = undefined;
  }

  private resetForm(): void {
    this.closeEditor('cancelled');
    this.formTarget.set(null);
    this.draft.set(emptyDraft);
    this.clearMessages();
  }

  private readonly focusControl = afterRenderEffect({
    write: () => {
      const target = this.focusTarget();

      if (!target) {
        return;
      }

      this.focusTarget.set(null);
      (target === 'heading' ? this.heading() : this.amountInput())?.nativeElement.focus();
    },
  });
}
