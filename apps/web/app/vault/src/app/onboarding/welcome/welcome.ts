/* eslint-disable max-lines -- The welcome route resumes both the previous wizard and the short plan. */
import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  DestroyRef,
  LOCALE_ID,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink, type UrlTree } from '@angular/router';
import { LoadingSkeleton } from '@nive/web-angular/ui/feedback/loading-skeleton';
import { CenteredLoader } from '@nive/web-angular/ui/feedback/centered-loader';
import {
  Alert,
  Button,
  Field,
  Heading,
  Input,
  Link,
  LinkButton,
  PinInput,
  Radio,
  RadioCard,
  Text,
} from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { ActionRow } from '@nive/web-angular/shared/action-row/action-row';
import { CopyCode } from '@nive/web-angular/shared/copy-code/copy-code';
import { Session } from '@nive/web-angular/auth/session/session';
import { WelcomeArt } from '@nive/web-angular/shared/welcome-art/welcome-art';

import { combinedPinSetup, pendingCombinedCredential } from '../../shared/passkey/combined-prf';
import { CreatePasskeyLink } from '../../shared/passkey/create-passkey-link';
import { canTryPrf } from '../../shared/vault/unlock-capabilities';
import { VaultWorkspace } from '../../db/vault-workspace';
import { DeferredRecoveryRequired } from '../../db/deferred-recovery';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { LedgerDay } from '../../finance/personal/ledger-day';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { debtPlanFragment, LedgerMoney } from '../../finance/personal/ledger-view';
import { LocalImport } from '../../finance/personal/local-import/local-import';
import { Household } from '../../household/household';
import { RecoveryReminder } from '../../vault/ceremony/recovery-reminder';
import { VaultCeremony } from '../../vault/ceremony/vault-ceremony';
import { parsePositiveAmount } from '../../finance/personal/positive-amount';
import { AgentSetup } from '../agent/agent-setup';
import { isEmptyOnboardingLedger, WelcomeEntry, welcomeEntryIssue } from '../welcome-entry';

import {
  hasWelcomeAgentPlan,
  welcomeAgentActions,
  welcomeAgentCheckMessage,
  welcomeAgentMissing,
  welcomeAgentPrompt,
} from './welcome-agent';
import { saveWelcomeBudget, welcomeBudgetScope } from './welcome-budget';
import {
  chooseWelcomeBranch,
  loadWelcomeCheckpoint,
  readCheckpoint,
  welcomeReturn,
  writeCheckpoint,
  type WelcomeCheckpoint,
} from './welcome-checkpoint';
import { guidedChoices, guidedTitle, type ChoiceStep } from './welcome-choices';
import { savedWelcomeDebt, saveWelcomeDebt, type WelcomeDebtAccount } from './welcome-debt';
import { WelcomeDebtFields } from './welcome-debt-fields';
import {
  adjacentWelcomeStep,
  householdSetupStep,
  previousWelcomeStep,
  reachesHousehold,
  resumeWelcomeStep,
  welcomeFlow,
  welcomeProgressSteps,
} from './welcome-flow';
import {
  presetSavingsAmount,
  reviewWelcomeSavings,
  saveWelcomeSavings,
  savingsTargetMinor,
  welcomeSavingsScope,
  type SavingsReview,
} from './welcome-savings';
import { welcomeImportedCount, welcomeSaveError, welcomeSaveReceipt } from './welcome-save';

type WelcomeStep = WelcomeCheckpoint['step'];

@Component({
  selector: 'app-welcome',
  imports: [
    ActionRow,
    CenteredLoader,
    LoadingSkeleton,
    AgentSetup,
    Alert,
    Button,
    CopyCode,
    CreatePasskeyLink,
    Field,
    Heading,
    Household,
    Input,
    LedgerMoney,
    Link,
    LinkButton,
    LocalImport,
    NavigationHeading,
    NgTemplateOutlet,
    PinInput,
    Radio,
    RadioCard,
    RouterLink,
    Text,
    RecoveryReminder,
    VaultCeremony,
    WelcomeArt,
    WelcomeDebtFields,
  ],
  providers: [...vaultWorkspaceProviders('personal'), LedgerStore, WelcomeEntry],
  templateUrl: './welcome.html',
  styleUrl: './welcome.css',
})
export class Welcome {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly session = inject(Session);
  private readonly store = inject(LedgerStore);
  private readonly entry = inject(WelcomeEntry);
  private readonly locale = inject(LOCALE_ID);
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly destroyRef = inject(DestroyRef);
  private readonly today = inject(LedgerDay).today;

  private readonly debtFields = viewChild(WelcomeDebtFields);
  private readonly importer = viewChild(LocalImport);

  private readonly rendered = signal(false);
  private readonly hasAccountPasskey = signal(false);
  private readonly loading = signal(false);
  private readonly savingsReview = signal<SavingsReview | null>(null);
  private readonly savingsTarget = signal<string | null>(null);

  private readonly loadLifetime = new AbortController();
  private readonly cancelLoad = this.destroyRef.onDestroy(() => this.loadLifetime.abort());
  private readonly savingsAmountInput = viewChild<ElementRef<HTMLInputElement>>('savingsAmountInput');
  private readonly ownerId = this.session.user()?.id;

  private arriving = true;
  private triedHeldPasskey = false;
  private pendingLimit: string | undefined;

  protected readonly workspace = inject(VaultWorkspace);

  protected readonly draft = signal<WelcomeCheckpoint | null>(null);
  protected readonly debtReview = signal<WelcomeDebtAccount | null>(null);
  protected readonly hasCheckpoint = signal(false);
  protected readonly operation = signal<'secure' | 'initialize' | 'save' | 'navigate' | 'check-agent' | null>(null);
  protected readonly error = signal('');
  protected readonly planAmount = signal('6000');
  protected readonly unlockPin = signal('');
  protected readonly unlockError = signal('');
  protected readonly savingsAmount = signal(presetSavingsAmount);
  protected readonly savingsAmountError = signal('');
  protected readonly agentResult = signal({ sequence: 0, message: '' });
  protected readonly agentConnected = signal(false);

  protected readonly steps = computed(() => welcomeFlow(this.draft() ?? { goal: 'spend', method: 'web' }));
  protected readonly householdStep = computed(() => householdSetupStep(this.draft()?.step));
  protected readonly savingWords = computed(() => Boolean(this.workspace.privateResource.recovery.passphrase()));
  protected readonly numberedSteps = computed(() => welcomeProgressSteps(this.steps(), this.draft()?.step));
  protected readonly position = computed(() => {
    const step = this.savingWords() ? 'words' : this.draft()?.step;

    return this.numberedSteps().findIndex((candidate) => candidate === step) + 1;
  });
  protected readonly importCount = computed(() => {
    const draft = this.draft();

    if (draft?.method !== 'import') {
      return null;
    }

    const ledger = this.store.ledger();

    // Recover imports already committed by older builds that used the goal request ID.
    return welcomeImportedCount(ledger, draft.importId) ?? welcomeImportedCount(ledger, draft.saveId);
  });
  protected readonly previousStep = computed(() => previousWelcomeStep(this.draft(), this.importCount() !== null));
  protected readonly returnTo = computed(() => welcomeReturn(this.draft()));

  protected readonly state = this.entry.state;
  protected readonly showAgent = computed(
    () => this.draft()?.step === 'agent' && (this.state() === 'empty' || this.state() === 'existing'),
  );
  protected readonly awaitsInitialPin = computed(() => {
    const draft = this.draft();

    return draft?.short === true && draft.step === 'create' && draft.security === 'pin' && !this.workspace.target();
  });
  protected readonly offerFirstPasskey = computed(
    () => this.awaitsInitialPin() && !this.hasAccountPasskey() && canTryPrf(this.workspace.capabilities.prf()),
  );
  protected readonly vaultIssue = computed(() => {
    const state = this.state();

    // Keep the selected invoice while the RFC write is being synchronized.
    return state === 'pending-sync' && this.importer()?.savingRfc() ? '' : welcomeEntryIssue(state);
  });
  protected readonly debtAccount = computed(() => savedWelcomeDebt(this.store.ledger(), this.draft()));
  protected readonly savedPlan = computed(() => {
    const draft = this.draft();

    return draft && welcomeSaveReceipt(this.store.ledger(), this.planId(draft));
  });
  protected readonly agentPrompt = computed(() => {
    const draft = this.draft();

    return draft?.method === 'agent' ? welcomeAgentPrompt(draft.goal, draft.period) : '';
  });
  protected readonly agentHasData = computed(() => this.state() === 'existing');
  protected readonly agentHasMovements = computed(() => this.store.ledger()?.movements.some(({ voided }) => !voided));
  protected readonly agentPlanReady = computed(() =>
    hasWelcomeAgentPlan(this.store.ledger(), this.draft()?.goal ?? 'spend', this.today()),
  );
  protected readonly agentAction = computed(() => welcomeAgentActions[this.draft()?.goal ?? 'spend']);
  protected readonly agentMissing = computed(() =>
    welcomeAgentMissing(this.store.ledger(), this.draft()?.goal ?? 'spend'),
  );
  protected readonly scope = computed(() => {
    const ledger = this.store.ledger();
    const draft = this.draft();

    return draft?.goal === 'saving'
      ? welcomeSavingsScope(this.locale, this.today(), draft, ledger)
      : welcomeBudgetScope(this.locale, this.today(), ledger, draft?.saveId, draft?.period);
  });
  protected readonly choices = computed(() => guidedChoices(this.locale, this.draft()?.period ?? 'monthly'));

  protected readonly homeState = { returningFromVaultSetup: true };

  readonly hidePairingNotices = this.showAgent;

  protected readonly prepareInitialPin = () => {
    this.error.set('');
    this.update({ step: 'create' });

    return this.secure();
  };

  protected readonly titleFor = (step: ChoiceStep) => guidedTitle(step, this.draft()?.period ?? 'monthly');

  protected readonly choicesFor = (step: ChoiceStep) => this.choices()[step];

  protected select(step: ChoiceStep, option: string): void {
    const draft = this.draft();

    if (!draft || this.choicesFor(step).every(({ value }) => !(value === option))) {
      return;
    }

    switch (step) {
      case 'goal':
        return this.selectBranch(draft, { goal: option as WelcomeCheckpoint['goal'], method: draft.method });
      case 'period':
        return this.update({ period: option as WelcomeCheckpoint['period'] });
      case 'method':
        return this.selectBranch(draft, { goal: draft.goal, method: option as WelcomeCheckpoint['method'] });
      case 'household-question':
        return this.update({ household: option as WelcomeCheckpoint['household'] });
      case 'budget':
        return this.update({ limit: option as WelcomeCheckpoint['limit'] });
      case 'savings-date':
        return this.update({ horizon: option as WelcomeCheckpoint['horizon'] });
      case 'debt-type':
        if (option !== draft.debtType) {
          this.debtReview.set(null);
          this.update({ debtType: option as WelcomeCheckpoint['debtType'] });
        }

        break;
    }
  }

  protected advance(event?: Event): void {
    event?.preventDefault();

    const draft = this.draft();

    if (!draft || this.operation() || this.workspace.busy()) {
      return;
    }

    if (!this.reviewStep(draft)) {
      return;
    }

    if (draft.step === 'household-question') {
      if (draft.household === 'yes') {
        const bringExpenses = this.store
          .ledger()
          ?.movements.some(({ movement, voided }) => !voided && movement.kind === 'expense');

        this.update({ bringExpenses });
        this.moveTo('household');
      } else if (draft.household === 'later') {
        this.moveTo('done');
      }

      return;
    }

    const next = adjacentWelcomeStep(this.steps(), draft.step, 1);

    if (next === 'household-question' && draft.method === 'import' && !this.savedPlan()) {
      void this.save(draft);
    } else if (next) {
      this.moveTo(next);
    }
  }

  protected submitPlan(event: Event): void {
    event.preventDefault();

    try {
      this.pendingLimit = parsePositiveAmount(this.planAmount(), 'MXN');
    } catch {
      this.error.set($localize`:@@guidedSavingsAmountInvalid:Enter a valid amount greater than zero.`);

      return;
    }

    this.startShort('web');
  }

  protected startShort(method: WelcomeCheckpoint['method']): void {
    if (this.operation() || this.workspace.busy()) {
      return;
    }

    this.error.set('');
    const security = this.prefersPin() ? 'pin' : null;
    const step = method === 'agent' && this.workspace.vaultReady() ? 'agent' : 'create';

    this.update({ method, step, security });
  }

  protected backToPlan(): void {
    this.error.set('');
    this.update({ method: 'web', step: 'plan' });
  }

  protected back(): void {
    const previous = this.previousStep();

    if (!previous || this.workspace.busy() || this.operation()) {
      return;
    }

    if (this.draft()?.step === 'create') {
      this.workspace.selectPinSetup(false);
    }

    this.moveTo(previous);
  }

  protected retry(): Promise<void> {
    this.error.set('');

    return this.entry.detect();
  }

  protected async unlock(event?: Event): Promise<void> {
    event?.preventDefault();
    const value = this.unlockPin();

    this.unlockPin.set('');
    this.unlockError.set('');

    const error = await this.entry.unlock(value);

    this.unlockError.set(error);
  }

  protected finish(): Promise<void> {
    return this.leave(this.router.parseUrl(this.returnTo() ?? '/home'));
  }

  protected skipImport(): void {
    const draft = this.draft();

    if (draft?.short) {
      this.backToPlan();

      return;
    }

    if (draft?.step === 'import') {
      this.continueImport(draft);
    }
  }

  protected openDebtPlan(accountId: string): Promise<void> {
    return this.leave(this.router.createUrlTree(['/personal/debts/detail'], { fragment: debtPlanFragment(accountId) }));
  }

  protected useWeb(): Promise<boolean> | void {
    const draft = this.draft();

    if (!draft) {
      return;
    }

    if (draft.short) {
      this.backToPlan();

      return;
    }

    this.selectBranch(draft, { goal: draft.goal, method: 'web' });
    this.moveTo(adjacentWelcomeStep(this.steps(), 'method', 1) ?? 'method');

    return this.router.navigate(['/welcome'], { replaceUrl: true });
  }

  protected async checkAgentPlan(): Promise<void> {
    const draft = this.draft();

    if (!draft || this.operation()) {
      return;
    }

    this.operation.set('check-agent');

    try {
      await this.workspace.refreshPersonal();

      const ledger = await this.store.refresh();

      if (!this.currentAccount() || this.operation() !== 'check-agent') {
        return;
      }

      if (hasWelcomeAgentPlan(ledger, draft.goal, this.today())) {
        await this.leave(this.router.parseUrl('/home'));
      } else {
        this.publishAgentResult(welcomeAgentCheckMessage(ledger, draft.goal, this.locale));
      }
    } catch {
      if (this.currentAccount() && this.operation() === 'check-agent') {
        this.publishAgentResult(
          $localize`:@@agentCheckError:Couldn’t check setup. Check your connection and try again.`,
        );
      }
    } finally {
      if (this.operation() === 'check-agent') {
        this.operation.set(null);
      }
    }
  }

  protected leaveAgentPlan(): Promise<void> {
    return this.leave(this.router.parseUrl('/home'), this.agentHasData());
  }

  private publishAgentResult(result: string): void {
    const time = new Intl.DateTimeFormat(this.locale, { hour: 'numeric', minute: '2-digit' }).format(Date.now());
    const checked = $localize`:@@guidedAgentCheckedAt:Checked at ${time}:time:.`;

    this.agentResult.update(({ sequence }) => ({ sequence: sequence + 1, message: `${result} ${checked}` }));
  }

  private selectBranch(draft: WelcomeCheckpoint, choice: Pick<WelcomeCheckpoint, 'goal' | 'method'>): void {
    const next = chooseWelcomeBranch(draft, choice);

    if (!(next !== draft)) {
      return;
    }

    this.agentConnected.set(false);
    this.debtReview.set(null);
    this.savingsReview.set(null);
    this.savingsTarget.set(null);
    this.savingsAmount.set(presetSavingsAmount);
    this.savingsAmountError.set('');
    this.error.set('');
    this.update(next);
  }

  private moveTo(step: WelcomeStep): void {
    this.workspace.pinDraft.set('');
    this.workspace.pinConfirmation.set('');
    this.agentConnected.set(false);
    this.agentResult.set({ sequence: 0, message: '' });
    this.error.set('');
    this.update({ step });
  }

  private reviewStep(draft: WelcomeCheckpoint): boolean {
    switch (draft.step) {
      case 'agent':
        return this.agentConnected();
      case 'debt-details': {
        const review = this.debtFields()?.read();

        if (!review) {
          return false;
        }

        this.debtReview.set(review);

        return true;
      }
      case 'savings-amount':
        return this.reviewAmount();
      case 'savings-date':
        return this.reviewSavingsDate(draft);
      default:
        return true;
    }
  }

  private reviewSavingsDate(draft: WelcomeCheckpoint): boolean {
    const targetMinor = this.savingsTarget();

    if (!targetMinor) {
      this.moveTo('savings-amount');

      return false;
    }

    this.savingsReview.set(reviewWelcomeSavings(this.today(), targetMinor, draft.horizon, this.store.ledger()));

    return true;
  }

  private reviewAmount(): boolean {
    const target = savingsTargetMinor(this.savingsAmount());

    this.savingsTarget.set(target);

    if (target === null) {
      this.savingsAmountError.set($localize`:@@guidedSavingsAmountInvalid:Enter a valid amount greater than zero.`);
      this.savingsAmountInput()?.nativeElement.focus();
    }

    return target !== null;
  }

  private continueImport(draft: WelcomeCheckpoint): void {
    const next = adjacentWelcomeStep(this.steps(), draft.step, 1);

    if (next) {
      // Older import drafts may already have a saved plan.
      this.moveTo(this.savedPlan() ? 'household-question' : next);
    }
  }

  private update(patch: Partial<WelcomeCheckpoint>): void {
    const current = this.draft();

    if (!current || !this.view || !this.ownerId || !this.currentAccount()) {
      return;
    }

    const draft = { ...current, ...patch };

    this.arriving = false;
    writeCheckpoint(this.view, this.ownerId, draft);
    this.hasCheckpoint.set(true);
    this.draft.set(draft);
  }

  private currentAccount(): boolean {
    return !this.destroyRef.destroyed && this.session.full() && this.session.user()?.id === this.ownerId;
  }

  private async leave(destination: UrlTree, clearCheckpoint = true): Promise<void> {
    this.operation.set('navigate');

    const navigated = await this.router.navigateByUrl(destination, {
      replaceUrl: true,
      state: this.homeState,
    });

    if (!navigated || !this.view || !this.ownerId) {
      this.operation.set(null);
    } else if (clearCheckpoint && readCheckpoint(this.view, this.ownerId)?.saveId === this.draft()?.saveId) {
      writeCheckpoint(this.view, this.ownerId, null);
    }
  }

  private async secure(): Promise<void> {
    const state = this.state();

    if (
      (state !== 'new' && state !== 'pending-setup') ||
      this.draft()?.step !== 'create' ||
      this.error() ||
      this.workspace.target()
    ) {
      return;
    }

    this.operation.set('secure');

    try {
      await this.workspace.startPersonalSetup();
    } catch {
      const message = this.workspace.objectBackups()
        ? $localize`:@@guidedSetupFailed:We couldn’t start setting up your space. Try again.`
        : $localize`:@@vaultBackupUnavailable:Data backups are unavailable right now.`;

      this.error.set(message);
    } finally {
      this.operation.set(null);
    }
  }

  private async save(draft: WelcomeCheckpoint): Promise<void> {
    this.operation.set('save');
    this.error.set('');
    const debt = this.debtReview();
    const savings = this.savingsReview();
    const authorize = () => this.currentAccount() && this.draft()?.saveId === draft.saveId;

    try {
      if (draft.goal === 'debt' && debt) {
        await saveWelcomeDebt(this.store, draft, debt, this.today(), authorize);
      } else if (draft.goal === 'saving' && savings) {
        await saveWelcomeSavings(this.store, draft.saveId, savings, authorize);
      } else if (draft.goal === 'spend') {
        await saveWelcomeBudget(
          this.store,
          { ...draft, saveId: this.planId(draft) },
          this.today(),
          authorize,
          this.pendingLimit,
        );
      }
    } catch (error) {
      this.error.set(error instanceof DeferredRecoveryRequired ? error.message : welcomeSaveError(draft.goal));
    } finally {
      this.operation.set(null);
    }
  }

  private planId(draft: WelcomeCheckpoint): string {
    // Two tabs starting the same Personal workspace share one plan receipt.
    return (draft.short ? this.workspace.target()?.scopeId : undefined) ?? draft.saveId;
  }

  private finishCreation(draft: WelcomeCheckpoint): void {
    if (!draft.vaultCreated) {
      this.update({ vaultCreated: true });
    }

    const next = adjacentWelcomeStep(this.steps(), draft.step, 1);

    if (next === 'household-question' && !draft.entry && !this.savedPlan()) {
      if (this.workspace.canWriteObject()) {
        void this.save(draft);
      }
    } else if (next) {
      this.moveTo(next);
    }
  }

  private opensAtHome(draft: WelcomeCheckpoint, state: ReturnType<WelcomeEntry['state']>): boolean {
    if (!this.arriving || (state !== 'empty' && state !== 'existing')) {
      return false;
    }

    // Data that arrives while this screen is open must not interrupt the setup in progress.
    this.arriving = false;

    return (
      (state === 'existing' || this.entry.hasHousehold()) &&
      !draft.entry &&
      !householdSetupStep(draft.step) &&
      !this.route.snapshot.queryParamMap.has('returnTo') &&
      !this.resumesImport(draft) &&
      draft.step !== 'household-question' &&
      draft.step !== 'done' &&
      !this.savedPlan() &&
      this.importCount() === null
    );
  }

  /** Saving an RFC while importing is not yet data to show on Home. */
  private resumesImport(draft: WelcomeCheckpoint): boolean {
    const ledger = this.store.ledger();

    return (
      draft.step === 'import' &&
      draft.vaultCreated &&
      !this.entry.hasHousehold() &&
      ledger !== null &&
      isEmptyOnboardingLedger({ ...ledger, ownerRfc: undefined, history: [] })
    );
  }

  private reconcileStep(draft: WelcomeCheckpoint, state: ReturnType<WelcomeEntry['state']>): void {
    if (draft.short) {
      this.reconcileShort(draft, state);

      return;
    }

    const personalSteps = this.steps().slice(0, this.steps().indexOf('household-question'));

    const existing = state === 'existing' && personalSteps.includes(draft.step);

    if (existing && this.savedPlan() && draft.step !== 'import') {
      const step = draft.step === 'create' && draft.method === 'import' ? 'import' : 'household-question';

      this.update({ step, vaultCreated: true });

      return;
    }

    if (existing && !draft.vaultCreated && !draft.entry) {
      void this.finish();

      return;
    }

    const missing = resumeWelcomeStep(draft, {
      vaultMissing: ['new', 'pending-setup'].includes(state),
      vaultEmpty: state === 'empty',
      debt: Boolean(this.debtReview()),
      savingsAmount: Boolean(this.savingsTarget()),
      savingsDate: this.savingsReview()?.startDate === this.today(),
    });

    if (missing) {
      this.moveTo(missing);

      return;
    }

    if (state === 'empty' || state === 'existing') {
      this.reconcileOpenVault(draft);
    } else {
      void this.secure();
    }
  }

  private reconcileShort(draft: WelcomeCheckpoint, state: ReturnType<WelcomeEntry['state']>): void {
    if (draft.step === 'assistant-phone') {
      this.startShort('agent');

      return;
    }

    if (this.startPinBeforePlan(draft, state)) {
      this.draft.set({ ...draft, step: 'create', security: 'pin' });

      return;
    }

    if (state !== 'empty' && state !== 'existing') {
      this.prepareShortVault(draft);

      return;
    }

    if (draft.step === 'plan' && state === 'existing' && !this.hasCheckpoint()) {
      void this.finish();
    } else if (draft.step === 'import' && this.importCount() !== null) {
      void this.finish();
    } else if (draft.step === 'agent-plan' && this.agentPlanReady()) {
      void this.finish();
    } else if (draft.step === 'create' && !this.error()) {
      this.completeShortSetup(draft);
    }
  }

  private prepareShortVault(draft: WelcomeCheckpoint): void {
    if (this.canInitializeWithHeldPasskey(draft)) {
      void this.initializeWithHeldPasskey();
    } else if (!this.awaitsInitialPin()) {
      void this.secure();
    }
  }

  private canInitializeWithHeldPasskey(draft: WelcomeCheckpoint): boolean {
    return Boolean(
      !this.triedHeldPasskey &&
      draft.step === 'create' &&
      draft.security !== 'pin' &&
      !this.workspace.pinSetupSelected() &&
      !this.workspace.hasBinding() &&
      this.workspace.canInitialize() &&
      this.workspace.showPrf() &&
      this.view &&
      this.ownerId &&
      pendingCombinedCredential(this.view, this.ownerId, 'personal'),
    );
  }

  private async initializeWithHeldPasskey(): Promise<void> {
    this.triedHeldPasskey = true;
    this.operation.set('initialize');

    try {
      await this.workspace.unlock(true, false, undefined, true);
    } finally {
      this.operation.set(null);
    }
  }

  private startPinBeforePlan(draft: WelcomeCheckpoint, state: ReturnType<WelcomeEntry['state']>): boolean {
    return (
      !this.hasCheckpoint() &&
      draft.step === 'plan' &&
      (state === 'new' || state === 'pending-setup') &&
      this.prefersPin()
    );
  }

  private prefersPin(): boolean {
    return (
      (this.session.snapshot().method === 'password' && !this.hasAccountPasskey()) ||
      combinedPinSetup(this.view, this.ownerId)
    );
  }

  private async loadDraft(draft: WelcomeCheckpoint, hasCheckpoint: boolean): Promise<void> {
    const cancellation = AbortSignal.any([this.session.cancellation(), this.loadLifetime.signal]);

    if (draft.short && !draft.vaultCreated && this.session.snapshot().method === 'password') {
      const hasPasskey = await this.workspace.hasAccountPasskey(cancellation);

      this.hasAccountPasskey.set(hasPasskey);
    }

    if (cancellation.aborted) {
      return;
    }

    this.hasCheckpoint.set(hasCheckpoint);
    this.draft.set(draft);

    await this.entry.detect();
  }

  private completeShortSetup(draft: WelcomeCheckpoint): void {
    if (!draft.vaultCreated) {
      this.update({ vaultCreated: true });
    }

    if (draft.method !== 'web') {
      this.moveTo(draft.method);
    } else if (this.savedPlan()) {
      void this.finish();
    } else if (!this.pendingLimit) {
      this.backToPlan();
    } else if (this.workspace.canWriteObject()) {
      void this.save(draft);
    }
  }

  private reconcileOpenVault(draft: WelcomeCheckpoint): void {
    if (draft.step === 'create' && !this.error()) {
      this.finishCreation(draft);
    } else if (draft.step === 'import' && this.importCount() !== null) {
      this.continueImport(draft);
    } else if (draft.step === 'agent-plan' && this.agentPlanReady()) {
      this.moveTo('household-question');
    }
  }

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly load = effect(() => {
    if (
      !this.rendered() ||
      this.draft() ||
      this.loading() ||
      this.router.currentNavigation() ||
      !this.view ||
      !this.ownerId
    ) {
      return;
    }

    const { draft, hasCheckpoint } = loadWelcomeCheckpoint(
      this.view,
      this.ownerId,
      this.route.snapshot.queryParamMap.get('returnTo'),
    );

    this.loading.set(true);
    untracked(() => void this.loadDraft(draft, hasCheckpoint));
  });

  private readonly resumePinChoice = effect(() => {
    if (this.draft()?.step === 'create' && this.workspace.canInitialize() && this.draft()?.security === 'pin') {
      untracked(() => this.workspace.selectPinSetup());
    }
  });

  private readonly advanceWhenReady = effect(() => {
    const draft = this.draft();
    const state = this.state();

    if (!draft || state === 'household' || this.operation() || this.workspace.busy() || !this.currentAccount()) {
      return;
    }

    const vaultExists = state === 'empty' || state === 'existing' || (state === 'locked' && draft.vaultCreated);

    if (reachesHousehold(draft) && vaultExists) {
      this.entry.handoffToHousehold();
    } else if (this.opensAtHome(draft, state)) {
      void this.leave(this.router.parseUrl('/home'));
    } else {
      this.reconcileStep(draft, state);
    }
  });
}
