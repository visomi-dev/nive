import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  LOCALE_ID,
  afterRenderEffect,
  computed,
  inject,
  input,
  linkedSignal,
  resource,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import {
  budgetKindFor,
  budgetLinePeriod,
  budgetChainKey,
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
import { Button, Field, Heading, Input, Link, LinkButton, Select, Text } from '@nive/web-angular/ui';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { MoreOptions } from '@nive/web-angular/shared/more-options/more-options';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';

import { injectFinanceSaveFeedback } from '../../finance-save-notice';
import { VaultWorkspace } from '../../../db/vault-workspace';
import { LedgerChanges, ledgerChangeError } from '../ledger-changes';
import { LedgerConfirmation } from '../ledger-confirmation';
import { LedgerDay } from '../ledger-day';
import { PeriodControl } from '../../../shared/period-control/period-control';
import { WorkspaceBackLink } from '../../../shared/workspace-back-link';
import { topicRoute } from '../personal-route';
import { PersonalState } from '../personal-state';
import { currentBudgetKind, totalsByCurrency } from '../personal-summary';
import { LedgerStore } from '../ledger-store';
import {
  LedgerDate,
  LedgerMoney,
  formatLedgerDate,
  formatLedgerMoney,
  formatLedgerRange,
  ledgerCurrencyDisplay,
  type LedgerCurrencyDisplay,
} from '../ledger-view';

type BudgetRow = ReturnType<typeof budgetViewForPeriod>['budgets'][number];
const emptyDraft = { accountId: '', category: '', amount: '' };

@Component({
  selector: 'app-personal-budgets',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    WelcomeArt,
    ActionRow,
    MoreOptions,
    WorkspaceBackLink,
    PeriodControl,
    NgTemplateOutlet,
    NavigationHeading,
    Button,
    Link,
    LinkButton,
    RouterLink,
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
  private readonly store = inject(LedgerStore);
  private readonly changes = inject(LedgerChanges);
  private readonly workspace = inject(VaultWorkspace);
  private readonly locale = inject(LOCALE_ID);
  private readonly activatedRoute = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly state = inject(PersonalState, { optional: true });
  private readonly today = inject(LedgerDay).today;

  private readonly confirmation = viewChild.required(LedgerConfirmation);

  private readonly focusTarget = signal<'heading' | 'amount' | null>(null);
  private readonly query = toSignal(this.activatedRoute.queryParamMap, {
    initialValue: this.activatedRoute.snapshot.queryParamMap,
  });

  readonly importedPeriod = input<BudgetPeriod | null>(null, { alias: 'imported-period' });

  protected readonly savedPeriod = computed(() => this.importedPeriod() ?? this.state?.importedPeriod());
  private readonly anchor = linkedSignal(
    () =>
      this.readAnchor(this.query().get('day')) ??
      this.savedPeriod()?.start ??
      untracked(() => this.state?.viewedBudgetPeriod()?.day) ??
      '',
  );

  private readonly storedKind = computed(() => budgetPeriodKind.safeParse(this.query().get('schedule')));

  private readonly saveFeedback = injectFinanceSaveFeedback('personal', () => Boolean(this.store.ledger()));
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

  protected readonly ledger = this.store.ledger;

  protected readonly kind = linkedSignal(() => {
    const stored = this.storedKind();

    if (stored.success) {
      return stored.data;
    }

    return (
      this.savedPeriod()?.kind ??
      untracked(() => this.state?.viewedBudgetPeriod()?.schedule) ??
      currentBudgetKind(this.ledger(), this.today())
    );
  });
  protected readonly formTarget = signal<{ period: BudgetPeriod; editing: boolean } | null>(null);
  protected readonly draft = signal(emptyDraft);
  protected readonly feedback = signal('');
  protected readonly error = signal('');
  protected readonly amountError = signal('');
  protected readonly categoryError = signal('');

  protected readonly period = computed(() => budgetPeriodContaining(this.kind(), this.anchor() || this.today()));
  protected readonly periodDates = computed(() => {
    const { start, end } = this.period();
    const first = formatLedgerDate(start, this.locale);
    const last = formatLedgerDate(end, this.locale);

    return $localize`:@@personalBudgetPeriodLabel:${first}:start: to ${last}:end:`;
  });
  protected readonly compactPeriod = computed(() => {
    const { start, end, kind } = this.period();

    if (kind === 'monthly') {
      return formatLedgerDate(start.slice(0, 7), this.locale, true);
    }

    return formatLedgerRange(
      start,
      end,
      this.locale,
      [start, end].some((date) => date.slice(0, 4) !== this.today().slice(0, 4)),
    );
  });
  protected readonly budgetView = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? budgetViewForPeriod(ledger, this.period(), this.today()) : null;
  });
  protected readonly budgets = computed(() => this.budgetView()?.budgets ?? []);
  protected readonly multipleBudgetAccounts = computed(
    () => new Set(this.budgets().map(({ accountId }) => accountId)).size > 1,
  );

  protected readonly route = topicRoute();
  protected readonly id = this.route.id;

  protected readonly detail = computed(() => this.budgets().find((row) => this.id() === this.categoryFragment(row)));
  protected readonly detailsInView = computed(() => {
    if (!this.route.routed) {
      return this.budgets();
    }

    const selected = this.detail();

    return selected ? [selected] : [];
  });
  protected readonly totals = computed(() =>
    totalsByCurrency(
      this.budgets().filter(({ archived, budget }) => !archived && budget),
      ({ availableMinor }) => availableMinor,
    ),
  );
  protected readonly editing = computed(() => this.formTarget()?.editing ?? false);
  protected readonly accounts = computed(() => this.store.ledger()?.accounts.filter(({ archived }) => !archived) ?? []);
  protected readonly showForm = computed(() => {
    if (!this.accounts().length) {
      return false;
    }

    return !this.route.routed || this.id() === 'add' || (this.editing() && Boolean(this.detail()));
  });
  protected readonly canWrite = computed(() => this.workspace.canWriteObject() && !this.changes.busy());
  protected readonly pending = computed(
    () =>
      (this.proposals.hasValue() ? this.proposals.value() : undefined)?.filter(
        ({ digest }) => !this.dismissed().has(digest),
      ) ?? [],
  );
  protected readonly currencyDisplay = computed(() => ledgerCurrencyDisplay(this.ledger()));
  protected readonly hasDismissed = computed(() =>
    (this.proposals.hasValue() ? this.proposals.value() : undefined)?.some(({ digest }) =>
      this.dismissed().has(digest),
    ),
  );
  protected readonly periodParams = computed(() => ({
    day: this.anchor() ? this.period().start : null,
    schedule: this.kind(),
  }));

  protected readonly earlierLabel = $localize`:@@personalBudgetEarlier:Earlier`;
  protected readonly laterLabel = $localize`:@@personalBudgetLater:Later`;
  protected readonly busy = this.changes.busy;
  protected readonly proposalError = this.proposals.error;
  protected readonly evidence = categoryMovements;
  protected readonly spending = categorySpending;

  protected categoryFragment(row: BudgetRow): string {
    return budgetChainKey(row.accountId, row.category);
  }

  protected chooseKind(value: string): void {
    this.kind.set(budgetPeriodKind.parse(value));
    this.updatePeriodUrl();
    this.resetForm();
  }

  protected move(direction: 'previous' | 'next'): void {
    const step = direction === 'previous' ? previousBudgetPeriod : nextBudgetPeriod;

    this.anchor.set(step(this.period()).start);
    this.updatePeriodUrl();
    this.resetForm();
  }

  protected edit(row: BudgetRow): void {
    this.resetForm();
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

    this.clearMessages();
    const operation = this.budgetOperation(ledger, account, target.period);

    if (!operation) {
      return;
    }

    const feedback = this.saveFeedback();

    try {
      const saved = await this.changes.save(operation, undefined, feedback.beforeWrite);

      if (!saved) {
        return;
      }

      // Changing the form's target also replaces the draft.
      if (this.draft() === draft) {
        this.resetForm();

        if (target.editing) {
          this.focusTarget.set('heading');
        }
      }

      this.feedback.set($localize`:@@budgetSaved:Budget saved.`);
    } catch (error) {
      feedback.reportFailure(() => this.error.set(ledgerChangeError(error)));
    }
  }

  protected async approve(proposal: CarryoverProposal): Promise<void> {
    if (!this.canWrite()) {
      return;
    }

    this.clearMessages();

    const feedback = this.saveFeedback();

    try {
      const saved = await this.changes.save(
        { kind: 'apply_carryover', proposal },
        (_before, _after, commit) =>
          this.confirmation().request(
            {
              title: $localize`:@@budgetCarryoverConfirmTitle:Approve carryover?`,
              lines: [this.explanation(proposal, 'code')],
              action: $localize`:@@budgetCarryoverConfirmAction:Apply carryover`,
            },
            commit,
          ),
        feedback.beforeWrite,
      );

      if (saved) {
        this.feedback.set($localize`:@@budgetCarryoverApplied:Carryover applied.`);
        this.focusTarget.set('heading');
      }
    } catch (error) {
      feedback.reportFailure(() => this.error.set(ledgerChangeError(error)));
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

  protected explanation(
    line: CarryoverProposal,
    display: LedgerCurrencyDisplay | 'code' = this.currencyDisplay(),
  ): string {
    const money = (amount: string) => formatLedgerMoney(amount, line.currency, this.locale, display, true);
    const start = (period: BudgetPeriod) => formatLedgerDate(period.start, this.locale);
    const end = (period: BudgetPeriod) => formatLedgerDate(period.end, this.locale);

    return $localize`:@@budgetCarryoverExplanation:${line.accountName}:account: · ${line.category}:category:. For ${start(line.source)}:sourceStart: to ${end(line.source)}:sourceEnd:, planned ${money(line.plannedMinor)}:planned: plus incoming carryover ${money(line.carryoverMinor)}:incoming: minus spent ${money(line.spentMinor)}:spent: equals ${money(line.availableMinor)}:available: carried to ${start(line.destination)}:targetStart: to ${end(line.destination)}:targetEnd:.`;
  }

  protected kindLabel(kind: BudgetPeriod['kind']): string {
    switch (kind) {
      case 'weekly':
        return $localize`:@@budgetWeekly:Every week`;
      case 'biweekly':
        return $localize`:@@budgetBiweekly:Twice a month`;
      case 'monthly':
        return $localize`:@@budgetMonthly:Every month`;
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
        $localize`:@@budgetPeriodConflict:To edit this account and category, set the budget schedule to “${this.kindLabel(existingKind)}:periodKind:”.`,
      );

      return;
    }

    let limitMinor: string;

    try {
      limitMinor = positiveMinor.parse(parseMoney(draft.amount.trim(), account.currency));
    } catch {
      this.amountError.set($localize`:@@budgetAmountInvalid:Enter a budget amount above zero in this currency.`);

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

  private readAnchor(date: string | null): string | undefined {
    if (!date || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) {
      return undefined;
    }

    const parsed = new Date(`${date}T00:00:00Z`);

    return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date ? date : undefined;
  }

  private updatePeriodUrl(): void {
    if (!this.route.routed) {
      return;
    }

    this.state?.viewedBudgetPeriod.set(this.periodParams());

    void this.router.navigate(['/personal/budget'], {
      queryParams: this.periodParams(),
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
  }

  private clearMessages(): void {
    this.feedback.set('');
    this.error.set('');
    this.amountError.set('');
    this.categoryError.set('');
  }

  private resetForm(): void {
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
