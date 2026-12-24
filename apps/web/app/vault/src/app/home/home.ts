import { DOCUMENT } from '@angular/common';
import {
  Component,
  type ElementRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import {
  budgetPeriodContaining,
  budgetPeriodKind,
  budgetsForPeriod,
  debtPaymentsForPeriod,
  listDebts,
  listGoals,
} from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Button, Card, Field, Heading, Input, LinkButton, Text } from '@nive/web-angular/ui';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';

import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { ledgerChangeError } from '../finance/personal/ledger-changes';
import { LedgerDay } from '../finance/personal/ledger-day';
import { LedgerStore } from '../finance/personal/ledger-store';
import { debtPlanFragment, LedgerDate, LedgerMoney } from '../finance/personal/ledger-view';
import { parsePositiveAmount } from '../finance/personal/positive-amount';
import { WelcomeEntry, welcomeEntryIssue } from '../onboarding/welcome-entry';
import { readCheckpoint } from '../onboarding/welcome/welcome-checkpoint';
import { welcomeExpenseDefaults } from '../onboarding/welcome/welcome-budget';
import { saveWelcomePlan, welcomeSaveReceipt } from '../onboarding/welcome/welcome-save';
import { RecoveryReminder } from '../vault/ceremony/recovery-reminder';

@Component({
  selector: 'app-home',
  imports: [
    Button,
    Card,
    Field,
    Heading,
    Input,
    LedgerDate,
    LedgerMoney,
    LinkButton,
    NavigationHeading,
    RecoveryReminder,
    RouterLink,
    Text,
    WelcomeArt,
  ],
  providers: [...vaultWorkspaceProviders, LedgerStore, WelcomeEntry],
  templateUrl: './home.html',
  styleUrl: './home.css',
})
export class Home {
  private readonly router = inject(Router);
  private readonly entry = inject(WelcomeEntry);
  private readonly store = inject(LedgerStore);
  private readonly workspace = inject(VaultWorkspace);
  private readonly session = inject(Session);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly restoreExpenseFocus = signal(false);
  private readonly expenseId = signal<string | null>(null);
  private readonly rendered = signal(false);
  private readonly checkedVault = signal(false);

  private readonly addExpense = viewChild<ElementRef<HTMLButtonElement>>('addExpense');

  private initialDetectionStarted = false;

  protected readonly today = inject(LedgerDay).today;

  protected readonly openingExpense = signal(false);
  protected readonly savingExpense = signal(false);
  protected readonly expenseError = signal('');
  protected readonly assistantDismissed = signal(false);
  protected readonly resumeSetup = signal(false);
  protected readonly showExpenseSaved = signal(false);

  protected readonly state = this.entry.state;
  protected readonly eligibleForSetup = computed(() => this.state() === 'new' || this.state() === 'empty');
  protected readonly vaultIssue = computed(() => welcomeEntryIssue(this.state()));
  protected readonly currentBudgets = computed(() => {
    const ledger = this.store.ledger();
    const today = this.today();

    return ledger
      ? budgetPeriodKind.options
          .flatMap((kind) => budgetsForPeriod(ledger, budgetPeriodContaining(kind, today), today))
          .filter(({ budget, archived }) => budget && !archived)
      : [];
  });
  protected readonly expenseDefaults = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? welcomeExpenseDefaults(ledger) : undefined;
  });
  protected readonly quickBudget = computed(() => {
    const defaults = this.expenseDefaults();

    return (
      defaults &&
      this.currentBudgets().find(
        ({ accountId, category, period }) =>
          accountId === defaults.accountId && category === defaults.category && period.kind === defaults.period,
      )
    );
  });
  protected readonly viewingWords = computed(() => Boolean(this.workspace.privateResource.recovery.passphrase()));
  protected readonly choosingExpense = computed(() => Boolean(this.expenseId()));
  protected readonly justSetUp = computed(
    () => this.router.lastSuccessfulNavigation()?.extras.state?.['returningFromVaultSetup'] === true,
  );
  protected readonly latestExpense = computed(() =>
    this.store
      .ledger()
      ?.movements.filter(({ movement, voided }) => movement.kind === 'expense' && !voided)
      .at(-1),
  );
  protected readonly latestExpenseAccount = computed(() =>
    this.store.ledger()?.accounts.find(({ id }) => id === this.latestExpense()?.movement.accountId),
  );
  protected readonly savingsGoals = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? listGoals(ledger, this.today()).filter(({ archived }) => !archived) : [];
  });
  protected readonly debts = computed(() => {
    const ledger = this.store.ledger();
    const today = this.today();

    if (!ledger) {
      return [];
    }

    const payments = debtPaymentsForPeriod(ledger, budgetPeriodContaining('monthly', today), today);

    return listDebts(ledger, today).map((debt) => ({
      ...debt,
      payment: payments.find(({ accountId, plannedMinor }) => accountId === debt.accountId && plannedMinor !== '0'),
    }));
  });

  protected readonly debtPlanFragment = debtPlanFragment;

  readonly returnVault = computed(() => this.workspace);
  readonly returnPending = computed(() => !this.checkedVault());

  readonly hideAppNavigation = this.viewingWords;

  protected detectVault(): Promise<void> {
    this.checkedVault.set(false);

    return this.entry.detect().finally(() => this.checkedVault.set(true));
  }

  protected async startExpense(): Promise<void> {
    const user = this.session.user()?.id;

    if (!user || !this.view || this.openingExpense()) {
      return;
    }

    this.openingExpense.set(true);
    this.showExpenseSaved.set(false);
    this.expenseError.set('');

    const key = `nive:quick-expense:${user}`;

    try {
      const stored = this.view.sessionStorage.getItem(key);
      const prior = await (stored ? this.store.runtimeSnapshot() : undefined);

      if (this.session.user()?.id !== user || !this.expenseDefaults()) {
        return;
      }

      const id = stored && prior && !welcomeSaveReceipt(prior.ledger, stored) ? stored : this.view.crypto.randomUUID();

      this.view.sessionStorage.setItem(key, id);
      this.expenseId.set(id);
    } catch (error) {
      this.expenseError.set(ledgerChangeError(error));
    } finally {
      this.openingExpense.set(false);
    }
  }

  protected cancelExpense(): void {
    const owner = this.session.user()?.id;

    if (owner) {
      this.view?.sessionStorage.removeItem(`nive:quick-expense:${owner}`);
    }

    this.expenseId.set(null);
    this.expenseError.set('');
    this.restoreExpenseFocus.set(true);
  }

  protected dismissAssistant(): void {
    this.assistantDismissed.set(true);
    this.view?.localStorage.setItem(`nive:assistant-dismissed:${this.session.user()?.id}`, 'true');
  }

  protected async saveExpense(event: Event, amount: string, note: string): Promise<void> {
    event.preventDefault();
    const budget = this.expenseDefaults();
    const requestId = this.expenseId();
    const owner = this.session.user()?.id;

    if (!budget || !requestId || !owner || this.savingExpense()) {
      return;
    }

    this.expenseError.set('');
    let amountMinor: string;

    try {
      amountMinor = parsePositiveAmount(amount, budget.currency);
    } catch {
      this.expenseError.set($localize`:@@guidedSavingsAmountInvalid:Enter a valid amount greater than zero.`);

      return;
    }

    this.savingExpense.set(true);

    try {
      const today = this.today();

      await saveWelcomePlan(
        this.store,
        requestId,
        today,
        () => [
          {
            kind: 'add_transaction',
            movementId: requestId,
            category: budget.category,
            movement: { kind: 'expense', accountId: budget.accountId, amountMinor, date: today, note: note.trim() },
          },
        ],
        {
          authorize: () => this.expenseId() === requestId && this.session.user()?.id === owner,
          compareReceipt: true,
        },
      );

      this.cancelExpense();
      this.showExpenseSaved.set(true);
    } catch (error) {
      this.expenseError.set(ledgerChangeError(error));
    } finally {
      this.savingExpense.set(false);
    }
  }

  private canStartWelcome(): boolean {
    return (
      this.state() === 'empty' &&
      this.router.lastSuccessfulNavigation()?.extras.state?.['returningFromVaultSetup'] !== true
    );
  }

  private readonly focusExpenseAction = afterRenderEffect({
    write: () => {
      const button = this.addExpense()?.nativeElement;

      if (!(button && this.restoreExpenseFocus())) {
        return;
      }

      button.focus();
      this.restoreExpenseFocus.set(false);
    },
  });

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly detectOnEntry = effect(() => {
    if (!this.rendered() || this.initialDetectionStarted || this.router.currentNavigation()) {
      return;
    }

    this.initialDetectionStarted = true;
    untracked(() => {
      const owner = this.session.user()?.id;

      if (owner && this.view) {
        this.assistantDismissed.set(this.view.localStorage.getItem(`nive:assistant-dismissed:${owner}`) === 'true');
      }

      void this.detectVault();
    });
  });

  private readonly routeSetup = effect(() => {
    const state = this.state();
    const eligible = this.eligibleForSetup();
    const owner = this.session.user()?.id;

    if (state === 'checking' || !this.view || !owner || this.router.currentNavigation()) {
      return;
    }

    const checkpoint = readCheckpoint(this.view, owner);
    const eligibleCheckpoint = eligible || state === 'pending-setup' || state === 'locked';
    const canResumeExisting = state === 'existing' && checkpoint?.vaultCreated === true;

    this.resumeSetup.set(Boolean(checkpoint) && (eligibleCheckpoint || canResumeExisting));

    if (!checkpoint && this.canStartWelcome()) {
      untracked(() => void this.router.navigateByUrl('/welcome', { replaceUrl: true }));
    }
  });
}
