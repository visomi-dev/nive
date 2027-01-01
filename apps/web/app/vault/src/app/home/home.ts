import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  type ElementRef,
  ViewContainerRef,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import type { BudgetPeriodKind } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { WelcomeArt, type WelcomeArtKind } from '@nive/web-angular/shared/welcome-art/welcome-art';
import { Button, Card, Field, Heading, Input, Link, LinkButton, Text } from '@nive/web-angular/ui';

import { recoveryBackupReady } from '../db/recovery-enrollment-status';
import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { ledgerChangeError } from '../finance/personal/ledger-changes';
import { LedgerDay } from '../finance/personal/ledger-day';
import { LedgerStore } from '../finance/personal/ledger-store';
import { LedgerDate, LedgerMoney, ledgerCurrencyDisplay } from '../finance/personal/ledger-view';
import { hasDebtPlan, hasSavingsGoal } from '../finance/personal/personal-summary';
import { parsePositiveAmount } from '../finance/personal/positive-amount';
import { WelcomeEntry } from '../onboarding/welcome-entry';
import { welcomeExpenseDefaults, welcomeSignupAccount } from '../onboarding/welcome/welcome-budget';
import { readCheckpoint, type WelcomeCheckpoint, writeCheckpoint } from '../onboarding/welcome/welcome-checkpoint';
import { saveWelcomePlan, welcomeSaveReceipt } from '../onboarding/welcome/welcome-save';
import { RecoveryReminder } from '../vault/ceremony/recovery-reminder';
import { needsVaultReturn } from '../vault/unlock/vault-return-screen';
import { pendingCombinedCredential } from '../shared/passkey/combined-prf';
import { vaultStorageKey } from '../shared/storage/local-data';

import { HomeSpending } from './home-spending/home-spending';
import { homeBudget, recentExpenses } from './home-summary';
import { HomeOpening, type HomeHeader } from './opening/home-opening';

@Component({
  selector: 'app-home',
  imports: [
    ActionRow,
    Button,
    Card,
    Field,
    Heading,
    HomeSpending,
    Input,
    LedgerDate,
    LedgerMoney,
    Link,
    LinkButton,
    NavigationHeading,
    NgTemplateOutlet,
    RecoveryReminder,
    RouterLink,
    Text,
    WelcomeArt,
  ],
  providers: [...vaultWorkspaceProviders('personal'), LedgerStore, WelcomeEntry],
  templateUrl: './home.html',
  styleUrl: './home.css',
})
export class Home {
  private readonly router = inject(Router);
  private readonly destroy = inject(DestroyRef);
  private readonly entry = inject(WelcomeEntry);
  private readonly store = inject(LedgerStore);
  private readonly workspace = inject(VaultWorkspace);
  private readonly session = inject(Session);
  private readonly view = inject(DOCUMENT).defaultView;

  private readonly spending = viewChild(HomeSpending);
  private readonly dock = viewChild('homeDock', { read: ViewContainerRef });
  private readonly backupReminder = viewChild(RecoveryReminder);

  private readonly restoreExpenseFocus = signal(false);
  private readonly expenseId = signal<string | null>(null);
  private readonly rendered = signal(false);
  private readonly checkedVault = signal(false);
  private readonly detectionOwner = signal<string | undefined>(undefined);
  private readonly focusHomeHeading = signal(false);
  private readonly setupCheckpoint = signal<WelcomeCheckpoint | null>(null);

  private readonly signupAccount = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? welcomeSignupAccount(ledger) : undefined;
  });

  protected readonly today = inject(LedgerDay).today;

  protected readonly budget = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? homeBudget(ledger, this.today(), this.signupAccount()?.currency) : null;
  });
  private readonly pendingPlan = computed(() => {
    const checkpoint = this.setupCheckpoint();
    const planning = ['plan', 'budget', 'debt-type', 'debt-details', 'savings-amount', 'savings-date'];

    if (!checkpoint || this.budget() || !planning.includes(checkpoint.step)) {
      return null;
    }

    const planId = (checkpoint.short ? this.workspace.target()?.scopeId : undefined) ?? checkpoint.saveId;

    return welcomeSaveReceipt(this.store.ledger(), planId) ? null : checkpoint;
  });

  private readonly field = viewChild<ElementRef<HTMLElement>>('homeField');
  private readonly mark = viewChild<ElementRef<HTMLElement>>('homeMark');
  private readonly addExpense = viewChild<ElementRef<HTMLButtonElement>>('addExpense');
  private readonly amountInput = viewChild<ElementRef<HTMLInputElement>>('amount');

  private mountedHeader?: HomeHeader;
  private initialDetectionStarted = false;
  private expenseResumeChecked = false;
  private expenseStorageKey: string | null = null;

  protected readonly opening = inject(HomeOpening);

  protected readonly openingExpense = signal(false);
  protected readonly savingExpense = signal(false);
  protected readonly expenseError = signal('');
  protected readonly assistantDismissed = signal(false);
  protected readonly showExpenseSaved = signal(false);
  protected readonly showBackupReminder = linkedSignal({
    source: () => {
      const reminder = this.backupReminder();

      return {
        eligible:
          reminder?.hasAttention() === true &&
          !this.hasSetupAttention() &&
          (!this.quickEntry() || reminder.backupPrimary()),
        notice: this.vaultNotice(),
      };
    },
    // A notice can take the slot before the reminder appears. Once visible, keep the backup action in place.
    computation: ({ eligible, notice }, previous) => eligible && (!notice || previous?.value === true),
  });

  protected readonly ledger = this.store.ledger;
  protected readonly hasHousehold = this.entry.hasHousehold;
  protected readonly currencyDisplay = computed(() =>
    ledgerCurrencyDisplay(this.ledger(), [this.hasHousehold() ? this.spending()?.householdCurrency() : undefined]),
  );
  protected readonly mainAccountCurrency = computed(() => this.signupAccount()?.currency);
  protected readonly expenseDefaults = computed(() => {
    const ledger = this.store.ledger();
    const signup = this.signupAccount();

    return ledger && signup ? welcomeExpenseDefaults(ledger, signup) : undefined;
  });
  protected readonly hasActiveAccount = computed(
    () => this.store.ledger()?.accounts.some(({ archived }) => !archived) === true,
  );
  protected readonly hasMovements = computed(
    () => this.store.ledger()?.movements.some(({ voided }) => !voided) === true,
  );
  protected readonly otherPlans = computed(() => {
    const ledger = this.store.ledger();

    return {
      debt: ledger !== null && hasDebtPlan(ledger, this.today()),
      savings: ledger !== null && hasSavingsGoal(ledger),
    };
  });

  protected readonly state = this.entry.state;
  protected readonly householdWithEmptyPersonal = computed(() => this.state() === 'empty' && this.entry.hasHousehold());
  protected readonly dataUnavailable = computed(() => this.state() === 'unavailable' && !this.store.ledger());
  protected readonly eligibleForSetup = computed(() => this.state() === 'new' || this.state() === 'empty');
  protected readonly expenses = computed(() => {
    const ledger = this.store.ledger();

    return ledger ? recentExpenses(ledger, this.today()) : [];
  });
  protected readonly resumeSetup = computed(() => this.setupCheckpoint() !== null);
  protected readonly startingWelcome = computed(() => this.canStartWelcome() && !this.resumeSetup());
  protected readonly canSetUpSpending = computed(() => this.eligibleForSetup() || this.state() === 'existing');

  protected readonly vaultIssue = this.entry.homeIssue;
  protected readonly workspaceNotice = this.workspace.notice;
  protected readonly vaultNotice = computed(() => {
    const notice = this.workspaceNotice();

    return (notice === recoveryBackupReady() ? '' : notice) || this.vaultIssue();
  });
  protected readonly hasSetupAttention = computed(
    () => this.resumeSetup() || this.state() === 'locked' || this.state() === 'pending-setup',
  );
  protected readonly setupDestination = computed(() => (this.resumeSetup() ? '/welcome' : '/vault'));
  protected readonly setupMessage = computed<{ prompt: string; art: WelcomeArtKind; detail?: string }>(() => {
    const state = this.state();
    const checkpoint = this.setupCheckpoint();
    const protectionArt = checkpoint?.security === 'pin' ? 'pin' : 'passkey';

    if (state === 'new' && !checkpoint?.entry) {
      return {
        prompt: $localize`:@@homeSetupFinish:Finish setting up Nive to see how much you have left.`,
        art: 'account',
      };
    }

    if (state === 'pending-setup') {
      return {
        prompt: $localize`:@@homeSetupProtect:You still need to finish protecting your data.`,
        art: protectionArt,
      };
    }

    if (state === 'locked') {
      return {
        prompt: $localize`:@@homeSetupUnlock:Unlock Nive to see your money.`,
        art: protectionArt,
      };
    }

    const pendingPlan = this.pendingPlan();

    if (pendingPlan) {
      const spendingPlan = pendingPlan.step === 'plan' || pendingPlan.step === 'budget';

      return {
        prompt: $localize`:@@homeSetupPlan:You still need to make your plan.`,
        art: pendingPlan.goal,
        detail: spendingPlan
          ? $localize`:@@homeSetupPlanDetail:It takes a minute: tell us how much you can spend.`
          : undefined,
      };
    }

    return { prompt: $localize`:@@homeSetupPending:Pick up where you left off.`, art: 'account' };
  });
  protected readonly setupPath = computed(() => (this.state() === 'new' ? '/welcome' : '/personal'));
  protected readonly viewingWords = computed(() => Boolean(this.workspace.privateResource.recovery.passphrase()));
  protected readonly quickEntry = computed(() => (this.expenseId() ? this.expenseDefaults() : undefined));
  protected readonly recoveryActive = computed(
    () => this.viewingWords() || this.backupReminder()?.handlingRecovery() === true,
  );
  protected readonly showHomeAttention = computed(
    () => !this.startingWelcome() && !this.quickEntry() && !this.dataUnavailable(),
  );
  protected readonly justSetUp = computed(
    () => this.router.lastSuccessfulNavigation()?.extras.state?.['returningFromVaultSetup'] === true,
  );
  protected readonly focusTitle = computed(() => this.focusHomeHeading() && !this.opening.pending());

  protected readonly canSaveExpense = this.workspace.canWriteObject;

  readonly returnVault = computed(() => this.workspace);
  readonly returnPending = computed(() => !this.checkedVault());
  readonly syncNotice = computed(() => {
    return this.recoveryActive() || (this.showHomeAttention() && !this.hasSetupAttention()) ? this.vaultNotice() : '';
  });

  readonly hideAppNavigation = this.viewingWords;

  focusAfterVaultReturn(): void {
    this.focusHomeHeading.set(true);
  }

  protected budgetTerm(schedule: BudgetPeriodKind | null): string {
    switch (schedule) {
      case 'weekly':
        return $localize`:@@homeUpcomingWeek:for the week`;
      case 'biweekly':
        return $localize`:@@homeUpcomingHalfMonth:for the half-month`;
      case 'monthly':
        return $localize`:@@homeUpcomingMonth:for the month`;
      default:
        return $localize`:@@homeUpcomingPlanned:planned`;
    }
  }

  protected async retryVault(): Promise<void> {
    this.focusHomeHeading.set(false);

    await this.detectVault();

    if (!needsVaultReturn(this.workspace)) {
      this.focusHomeHeading.set(true);
    }
  }

  protected async startExpense(resume = false): Promise<void> {
    const user = this.session.user()?.id;

    if (!user || !this.view || this.openingExpense()) {
      return;
    }

    this.openingExpense.set(true);
    this.showExpenseSaved.set(false);
    this.expenseError.set('');

    const key = vaultStorageKey(`nive:quick-expense:${user}`);

    try {
      const pendingId = await this.pendingExpenseId(this.view, key);

      if (this.destroy.destroyed || this.session.user()?.id !== user || !this.expenseDefaults()) {
        return;
      }

      if (resume && !pendingId) {
        this.view.sessionStorage.removeItem(key);

        return;
      }

      const id = pendingId ?? this.view.crypto.randomUUID();

      this.expenseStorageKey = key;
      this.focusHomeHeading.set(false);
      this.expenseId.set(id);
    } catch (error) {
      this.expenseError.set(ledgerChangeError(error));
    } finally {
      this.openingExpense.set(false);
    }
  }

  protected rememberExpense(): void {
    const requestId = this.expenseId();
    const key = this.expenseStorageKey;

    if (requestId && key) {
      this.view?.sessionStorage.setItem(key, requestId);
    }
  }

  protected cancelExpense(): void {
    this.clearExpenseRequest();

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

    if (!budget || !requestId || !owner || this.savingExpense() || !this.canSaveExpense()) {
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
      this.rememberExpense();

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

  private detectVault(): Promise<void> {
    this.detectionOwner.set(this.session.user()?.id);
    this.checkedVault.set(false);

    return this.entry.detect().finally(() => this.checkedVault.set(true));
  }

  private clearExpenseRequest(): void {
    if (!this.expenseStorageKey) {
      return;
    }

    this.view?.sessionStorage.removeItem(this.expenseStorageKey);
    this.expenseStorageKey = null;
  }

  private async pendingExpenseId(view: Window, key: string): Promise<string | null> {
    const stored = view.sessionStorage.getItem(key);

    if (!stored) {
      return null;
    }

    const prior = await this.store.runtimeSnapshot();

    return welcomeSaveReceipt(prior.ledger, stored) ? null : stored;
  }

  private canStartWelcome(): boolean {
    return (
      this.state() === 'empty' &&
      !this.householdWithEmptyPersonal() &&
      this.router.lastSuccessfulNavigation()?.extras.state?.['returningFromVaultSetup'] !== true
    );
  }

  private updateOpeningHeader(): void {
    const field = this.field()?.nativeElement;
    const mark = this.mark()?.nativeElement;
    const container = this.dock();
    const ready = this.workspace.vaultReady();

    if (this.opening.pending() && !ready) {
      this.checkPendingOpening();

      return;
    }

    if (!ready || !field || !mark || !container || this.dataUnavailable() || this.quickEntry()) {
      this.clearOpeningHeader();

      return;
    }

    if (this.mountedHeader?.container === container && !this.opening.pending()) {
      return;
    }

    this.mountedHeader = { field, mark, container };

    if (this.opening.pending()) {
      this.opening.complete(this.mountedHeader);
      this.focusHomeHeading.set(true);
    } else {
      this.opening.header.set(this.mountedHeader);
    }
  }

  private clearOpeningHeader(): void {
    if (this.opening.header() === this.mountedHeader) {
      this.opening.header.set(null);
      this.opening.arriving.set(false);
    }

    this.mountedHeader = undefined;
  }

  private checkPendingOpening(): void {
    const owner = this.session.user()?.id;
    const skipAutomatic = this.workspace.hasBinding() && this.workspace.skipAutomaticPasskey();
    const chained =
      this.view &&
      owner &&
      this.workspace.hasBinding() &&
      this.workspace.canUnlockPasskey() &&
      !this.workspace.missingPasskey() &&
      !skipAutomatic &&
      pendingCombinedCredential(this.view, owner, 'personal');

    if (this.opening.carried()) {
      this.opening.onCancel(() => this.workspace.vault.lock(false));
    }

    if (this.checkedVault() && !this.workspace.busy() && !chained) {
      if (skipAutomatic && this.state() === 'locked') {
        this.opening.finishAtUnlock();
      } else {
        this.opening.cancel();
      }
    }
  }

  private reconcileSetup(view: Window, owner: string): void {
    const state = this.state();

    if (state === 'checking') {
      return;
    }

    const checkpoint = readCheckpoint(view, owner);
    const household = this.householdWithEmptyPersonal();

    if (state === 'existing' || household) {
      this.setupCheckpoint.set(null);

      if (checkpoint && (!household || checkpoint.entry !== 'household' || checkpoint.step === 'done')) {
        writeCheckpoint(view, owner, null);
      }

      return;
    }

    const eligibleCheckpoint = this.eligibleForSetup() || state === 'pending-setup' || state === 'locked';

    this.setupCheckpoint.set(eligibleCheckpoint ? checkpoint : null);

    if (!checkpoint && this.canStartWelcome()) {
      untracked(() => void this.router.navigateByUrl('/welcome', { replaceUrl: true }));
    }
  }

  private readonly focusAmount = afterRenderEffect({
    write: () => this.amountInput()?.nativeElement.focus(),
  });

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

  private readonly initialize = afterNextRender(() => {
    this.rendered.set(true);

    this.destroy.onDestroy(() => {
      this.clearOpeningHeader();

      // A save may already be committing. Let the next visit reconcile its receipt.
      if (!this.savingExpense()) {
        this.clearExpenseRequest();
      }
    });
  });

  private readonly publishHeader = afterRenderEffect({
    write: () => {
      this.updateOpeningHeader();
    },
  });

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

  private readonly resumeExpense = effect(() => {
    if (this.expenseResumeChecked || this.state() !== 'existing' || !this.expenseDefaults() || !this.view) {
      return;
    }

    this.expenseResumeChecked = true;

    if (!this.router.lastSuccessfulNavigation()?.previousNavigation) {
      untracked(() => void this.startExpense(true));
    }
  });

  private readonly routeSetup = effect(() => {
    const owner = this.session.user()?.id;

    if (this.view && owner && owner === this.detectionOwner() && !this.router.currentNavigation()) {
      this.reconcileSetup(this.view, owner);
    }
  });
}
