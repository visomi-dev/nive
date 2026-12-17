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
import { Router, RouterLink, type UrlCreationOptions } from '@angular/router';

import { activityFailure } from '../../observability/browser-telemetry';
import { Session } from '../../auth/session/session';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { LedgerDay } from '../../finance/personal/ledger-day';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { debtPlanFragment, LedgerMoney } from '../../finance/personal/ledger-view';
import { LocalImport } from '../../finance/personal/local-import/local-import';
import { CopyCode } from '../../shared/copy-code/copy-code';
import { NavigationHeading } from '../../shared/navigation-heading';
import { vaultErrorCode, vaultMessage } from '../../shared/vault/vault-messages';
import { Alert, Button, Card, Field, Heading, Input, LinkButton, PinInput, Radio, RadioCard, Text } from '../../ui';
import { CenteredLoader } from '../../ui/feedback/centered-loader';
import { LoadingSkeleton } from '../../ui/feedback/loading-skeleton';
import { VaultCeremony } from '../../vault/ceremony/vault-ceremony';
import { AgentSetup } from '../agent/agent-setup';
import { WelcomeEntry, welcomeEntryIssue } from '../welcome-entry';

import { welcomeActivity } from './welcome-activity';
import { WelcomeArt } from './welcome-art/welcome-art';
import { matchesWelcomeAgentPlan, welcomeAgentPrompt } from './welcome-agent';
import { saveWelcomeBudget, welcomeBudgetScope } from './welcome-budget';
import { defaultCheckpoint, readCheckpoint, writeCheckpoint, type WelcomeCheckpoint } from './welcome-checkpoint';
import { guidedChoices, guidedTitles, type ChoiceStep } from './welcome-choices';
import { savedWelcomeDebt, saveWelcomeDebt, type WelcomeDebtAccount } from './welcome-debt';
import { WelcomeDebtFields } from './welcome-debt-fields';
import {
  isGuidedSavings,
  presetSavingsAmount,
  saveWelcomeSavings,
  savingsDestination,
  savingsTargetDate,
  savingsTargetMinor,
  welcomeSavingsScope,
  type SavingsReview,
} from './welcome-savings';
import { welcomeImportedCount, welcomeSaveError, welcomeSaveReceipt } from './welcome-save';

import type { BrowserOutcome } from '@visomi-stack/web-shared-observability';

@Component({
  selector: 'app-welcome',
  imports: [
    CenteredLoader,
    LoadingSkeleton,
    AgentSetup,
    Alert,
    Button,
    Card,
    CopyCode,
    Field,
    Heading,
    Input,
    LedgerMoney,
    LinkButton,
    LocalImport,
    NavigationHeading,
    NgTemplateOutlet,
    PinInput,
    Radio,
    RadioCard,
    RouterLink,
    Text,
    VaultCeremony,
    WelcomeArt,
    WelcomeDebtFields,
  ],
  providers: [...vaultWorkspaceProviders, LedgerStore, WelcomeEntry],
  templateUrl: './welcome.html',
  styleUrl: './welcome.css',
})
export class Welcome {
  private readonly router = inject(Router);
  private readonly session = inject(Session);
  private readonly store = inject(LedgerStore);
  private readonly entry = inject(WelcomeEntry);
  private readonly locale = inject(LOCALE_ID);
  private readonly view = inject(DOCUMENT).defaultView;
  private readonly destroyRef = inject(DestroyRef);
  private readonly today = inject(LedgerDay).today;

  private readonly debtFields = viewChild(WelcomeDebtFields);

  private readonly rendered = signal(false);
  private readonly savingsReview = signal<SavingsReview | null>(null);

  private readonly savingsAmountInput = viewChild<ElementRef<HTMLInputElement>>('savingsAmountInput');
  private readonly ownerId = this.session.user()?.id;
  private readonly activity = welcomeActivity();

  private started = false;

  protected readonly workspace = inject(VaultWorkspace);

  protected readonly draft = signal<WelcomeCheckpoint | null>(null);
  protected readonly debtReview = signal<WelcomeDebtAccount | null>(null);
  protected readonly hasCheckpoint = signal(false);
  protected readonly operation = signal<'secure' | 'save' | 'navigate' | null>(null);
  protected readonly error = signal('');
  protected readonly unlockPin = signal('');
  protected readonly unlockError = signal('');
  protected readonly savingsAmount = signal(presetSavingsAmount);
  protected readonly savingsAmountError = signal('');
  protected readonly agentConnected = signal(false);
  protected readonly agentCheckFailed = signal(false);

  protected readonly state = this.entry.state;

  protected readonly showAgent = computed(() => {
    const draft = this.draft();

    if (draft?.step !== 'agent' || !draft.agent) {
      return false;
    }

    const state = this.state();
    const lockedHere = state === 'locked' && this.workspace.hasBinding();

    return state !== 'checking' && !lockedHere;
  });
  protected readonly vaultIssue = computed(() => welcomeEntryIssue(this.state()));
  protected readonly guidedSavings = computed(() => isGuidedSavings(this.draft()));
  protected readonly agentTarget = computed(() => {
    const preset = this.draft()?.agent?.presetTarget ? savingsTargetMinor(presetSavingsAmount) : null;

    return this.savingsReview()?.targetMinor ?? preset;
  });
  protected readonly agentMatch = computed(() => {
    const draft = this.draft();

    return (
      draft?.method === 'agent' &&
      matchesWelcomeAgentPlan(this.store.ledger(), draft, this.agentTarget(), this.debtReview())
    );
  });
  protected readonly debtAccount = computed(() => savedWelcomeDebt(this.store.ledger(), this.draft()));
  protected readonly completion = computed(() => {
    const draft = this.draft();

    if (
      !draft ||
      this.state() !== 'existing' ||
      (draft.step !== 'secure' && draft.step !== 'import' && draft.step !== 'achievement')
    ) {
      return false;
    }

    if (draft.method === 'agent') {
      return this.agentMatch();
    }

    if (draft.goal === 'debt') {
      return Boolean(this.debtAccount());
    }

    const receipt = welcomeSaveReceipt(this.store.ledger(), draft.saveId);
    const savedGoal = receipt?.results.some((reference) => 'goalId' in reference);

    return this.guidedSavings() ? savedGoal === true : draft.goal === 'spend' && savedGoal === false;
  });
  protected readonly afterSecure = computed(() => {
    const step = this.draft()?.step;

    return step === 'import' || step === 'achievement';
  });
  protected readonly canShowStep = computed(() =>
    this.state() === 'existing' ? this.completion() : !this.afterSecure(),
  );
  protected readonly importCount = computed(() => {
    const draft = this.draft();

    if (draft?.method !== 'import') {
      return null;
    }

    const ledger = this.store.ledger();

    // Recover imports already committed by older builds that used the goal request ID.
    return welcomeImportedCount(ledger, draft.importId) ?? welcomeImportedCount(ledger, draft.saveId);
  });
  protected readonly totalSteps = computed(() => (this.draft()?.method === 'import' ? 6 : 5));
  protected readonly agentPrompt = computed(() => {
    const draft = this.draft();

    return draft ? welcomeAgentPrompt(draft, this.locale, this.agentTarget(), this.debtReview()) : '';
  });
  protected readonly canFallBack = computed(() => this.state() !== 'existing');
  protected readonly setupPin = computed(
    () => this.workspace.capabilities.prf() === 'unavailable' || this.draft()?.security === 'pin',
  );
  protected readonly scope = computed(() => {
    const ledger = this.store.ledger();
    const draft = this.draft();

    return this.guidedSavings()
      ? welcomeSavingsScope(this.locale, this.today(), draft, ledger, draft?.agent?.requestId)
      : welcomeBudgetScope(this.locale, this.today(), ledger, draft?.saveId);
  });

  protected readonly debtPlanFragment = debtPlanFragment;
  protected readonly agentPromptLabel = $localize`:@@guidedAgentCopyPrompt:Copy text for your agent`;
  protected readonly titles = guidedTitles;
  protected readonly choices = guidedChoices(this.locale);
  protected readonly positions = [1, 2, 3, 4, 5, 6];
  protected readonly number = { goal: 1, method: 2, shape: 3, agent: 4, secure: 4, import: 5 };

  protected titleFor(step: ChoiceStep): string {
    return this.titles[step];
  }

  protected choicesFor(step: ChoiceStep) {
    return this.choices[step];
  }

  protected select(step: ChoiceStep, option: string): void {
    switch (step) {
      case 'goal':
        this.update({ goal: option as WelcomeCheckpoint['goal'] });
        break;
      case 'method':
        this.update({ method: option as WelcomeCheckpoint['method'] });
        break;
      case 'shape':
        this.update({ limit: option as WelcomeCheckpoint['limit'] });
        break;
      case 'horizon':
        this.update({ horizon: option as WelcomeCheckpoint['horizon'] });
        break;
      case 'debtType':
        this.debtReview.set(null);
        this.update({ debtType: option as WelcomeCheckpoint['debtType'] });
        break;
      case 'secure':
        if (option === 'passkey') {
          this.workspace.pinDraft.set('');
          this.workspace.pinConfirmation.set('');
        }

        this.update({ security: option as WelcomeCheckpoint['security'] });
        break;
    }
  }

  protected advance(event: Event): void {
    event.preventDefault();

    const draft = this.draft();

    if (!draft || this.operation()) {
      return;
    }

    switch (draft.step) {
      case 'goal':
        this.update({ step: 'method' });
        break;
      case 'method':
        this.update({ step: 'shape' });
        break;
      case 'shape':
      case 'agent':
        this.advanceShape(draft);
        break;
      case 'secure':
      case 'import':
      case 'achievement':
        break;
    }
  }

  protected back(step: 'goal' | 'method' | 'shape'): void {
    if (step === 'shape') {
      if (this.workspace.busy() || this.operation()) {
        return;
      }

      this.workspace.pinDraft.set('');
      this.workspace.pinConfirmation.set('');
    }

    this.savingsReview.set(null);
    this.error.set('');
    this.update({ step }, 'cancelled');
  }

  protected retry(): Promise<void> {
    this.error.set('');

    return this.entry.detect();
  }

  protected async unlock(event?: Event): Promise<void> {
    event?.preventDefault();

    const pin = this.workspace.showPin() ? new TextEncoder().encode(this.unlockPin()) : undefined;

    this.unlockPin.set('');
    this.unlockError.set('');

    try {
      await this.store.open(pin);
    } catch (error) {
      this.unlockError.set(vaultMessage(vaultErrorCode(error)));
    } finally {
      pin?.fill(0);
    }
  }

  protected finish(): Promise<void> {
    return this.leave('/home');
  }

  protected skipImport(): void {
    this.update({ step: 'achievement' }, 'cancelled');
  }

  protected openDebtPlan(accountId: string): Promise<void> {
    return this.leave('/personal', { fragment: debtPlanFragment(accountId) });
  }

  protected useWeb(): Promise<boolean> | void {
    const draft = this.draft();
    const target = this.agentTarget();

    if (draft?.goal === 'saving' && target) {
      this.reviewSavings(draft, target, this.today());
    }

    this.agentConnected.set(false);
    this.update({ step: 'secure', method: 'web', agent: undefined }, 'cancelled');

    return this.router.navigate(['/welcome'], { replaceUrl: true });
  }

  protected async checkAgentPlan(): Promise<void> {
    this.agentCheckFailed.set(false);

    try {
      await this.store.refresh();
    } catch (error) {
      this.activity.retry(activityFailure(error));
      this.agentCheckFailed.set(true);
    }
  }

  private advanceShape(draft: WelcomeCheckpoint): void {
    const startDate = draft.step === 'agent' && draft.agent ? draft.agent.startDate : this.today();

    if (draft.goal === 'debt') {
      const review = this.debtFields()?.read();

      if (!review) {
        this.activity.retry('error');

        return;
      }

      this.debtReview.set(review);
    } else if (isGuidedSavings(draft)) {
      const targetMinor = savingsTargetMinor(this.savingsAmount());

      if (targetMinor === null) {
        this.activity.retry('error');
        this.savingsAmountError.set($localize`:@@guidedSavingsAmountInvalid:Enter a valid amount greater than zero.`);
        this.savingsAmountInput()?.nativeElement.focus();

        return;
      }

      this.reviewSavings(draft, targetMinor, startDate);
    }

    if (draft.step === 'agent') {
      return;
    }

    if (draft.method === 'agent') {
      this.update({
        step: 'agent',
        agent: {
          startDate,
          requestId: crypto.randomUUID(),
          accountId: crypto.randomUUID(),
          presetTarget: this.savingsReview()?.targetMinor === savingsTargetMinor(presetSavingsAmount),
        },
      });
    } else {
      this.update({ step: 'secure' });
    }
  }

  private reviewSavings(draft: WelcomeCheckpoint, targetMinor: string, startDate: string): void {
    this.savingsReview.set({
      startDate,
      targetMinor,
      targetDate: savingsTargetDate(startDate, draft.horizon),
      accountId: savingsDestination(this.store.ledger())?.id,
    });
  }

  private update(patch: Partial<WelcomeCheckpoint>, outcome: BrowserOutcome = 'success'): void {
    const current = this.draft();

    if (!current || !this.view || !this.ownerId || !this.currentAccount()) {
      return;
    }

    const draft = { ...current, ...patch };

    if (draft.step !== current.step) {
      this.activity.finish(current.step, outcome);
    }

    writeCheckpoint(this.view, this.ownerId, draft);
    this.hasCheckpoint.set(true);
    this.draft.set(draft);
  }

  private currentAccount(): boolean {
    return !this.destroyRef.destroyed && this.session.full() && this.session.user()?.id === this.ownerId;
  }

  private async leave(path: string, extras?: UrlCreationOptions): Promise<void> {
    this.activity.finish('achievement', 'success', true);
    this.operation.set('navigate');

    const navigated = await this.router.navigateByUrl(this.router.createUrlTree([path], extras), { replaceUrl: true });

    if (!navigated || !this.view || !this.ownerId) {
      this.operation.set(null);
    } else if (readCheckpoint(this.view, this.ownerId)?.saveId === this.draft()?.saveId) {
      writeCheckpoint(this.view, this.ownerId, null);
    }
  }

  private async secure(): Promise<void> {
    this.operation.set('secure');

    try {
      await this.workspace.startPersonalSetup();
    } catch (error) {
      this.activity.retry(activityFailure(error));
      const message = this.workspace.objectBackups()
        ? $localize`:@@guidedSetupFailed:Couldn’t start vault setup. Try again.`
        : $localize`:@@vaultBackupUnavailable:The Vault backup service is unavailable right now.`;

      this.error.set(message);
    } finally {
      this.operation.set(null);
    }
  }

  private async save(draft: WelcomeCheckpoint, savings: SavingsReview | null): Promise<void> {
    this.operation.set('save');
    const debt = this.debtReview();

    try {
      if (draft.goal === 'debt' && debt) {
        await saveWelcomeDebt(this.store, draft, debt, this.today(), () => this.currentAccount());
      } else if (savings) {
        await saveWelcomeSavings(
          this.store,
          draft.saveId,
          savings,
          () => this.currentAccount() && this.state() === 'empty',
        );
      } else {
        await saveWelcomeBudget(this.store, draft, this.today(), () => this.currentAccount());
      }
    } catch (error) {
      this.activity.retry(activityFailure(error));
      this.error.set(welcomeSaveError(draft.goal));
    } finally {
      this.operation.set(null);
    }
  }

  private continueSecure(
    draft: WelcomeCheckpoint,
    state: ReturnType<WelcomeEntry['state']>,
    savings: SavingsReview | null,
  ): void {
    if (state !== 'empty' && state !== 'new' && state !== 'pending-setup') {
      return;
    }

    const needsSavingsReview = isGuidedSavings(draft) && savings?.startDate !== this.today();
    const needsDebtReview = draft.goal === 'debt' && !this.debtReview();

    if (needsSavingsReview || needsDebtReview) {
      // The amount is kept only in this tab and the reviewed dates must still be current.
      this.savingsReview.set(null);
      this.update({ step: 'shape' }, 'cancelled');

      return;
    }

    if (!this.workspace.target() && state !== 'empty') {
      void this.secure();
    } else if (state === 'empty' && this.workspace.canWriteObject()) {
      void this.save(draft, savings);
    }
  }

  private resolveExisting(draft: WelcomeCheckpoint, saved: boolean, imported: boolean): void {
    if (!saved) {
      void this.finish();

      return;
    }

    this.error.set('');

    if (draft.step === 'secure') {
      this.update({ step: draft.method === 'import' ? 'import' : 'achievement' });
    } else if (draft.step === 'import' && imported) {
      this.update({ step: 'achievement' });
    }
  }

  private readonly trackActivity = effect(() => {
    const state = this.state();
    const visible =
      this.showAgent() || (state !== 'checking' && state !== 'locked' && !this.vaultIssue() && this.canShowStep());
    const step = visible ? this.draft()?.step : undefined;

    untracked(() => this.activity.observe(step));
  });

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly load = effect(() => {
    if (!this.rendered() || this.started || this.router.currentNavigation() || !this.view || !this.ownerId) {
      return;
    }

    this.started = true;
    const checkpoint = readCheckpoint(this.view, this.ownerId);

    this.hasCheckpoint.set(Boolean(checkpoint));
    this.draft.set(checkpoint ?? defaultCheckpoint(crypto.randomUUID()));
    untracked(() => void this.entry.detect());
  });

  private readonly chooseUnlockMethod = effect(() => {
    const available = this.draft()?.step === 'secure' && this.workspace.canInitialize();
    const usePin = this.setupPin();

    if (available) {
      untracked(() => this.workspace.selectPinSetup(usePin));
    }
  });

  private readonly advanceWhenReady = effect(() => {
    const draft = this.draft();
    const state = this.state();
    const saved = this.completion();
    const imported = this.importCount() !== null;
    const failed = this.error();
    const operation = this.operation();
    const vaultBusy = this.workspace.busy();
    const savings = this.savingsReview();

    if (!draft || draft.step === 'agent' || operation || vaultBusy || !this.currentAccount()) {
      return;
    }

    if (state === 'existing') {
      untracked(() => this.resolveExisting(draft, saved, imported));
    } else if (draft.step === 'import' || draft.step === 'achievement') {
      if (state === 'new' || (state === 'empty' && !this.canShowStep())) {
        untracked(() => this.update(defaultCheckpoint(crypto.randomUUID())));
      }
    } else if (!failed && draft.step === 'secure') {
      this.continueSecure(draft, state, savings);
    }
  });

  private readonly advanceAfterAgent = effect(() => {
    const draft = this.draft();
    const state = this.state();
    const matched = this.agentMatch();

    if (draft?.step === 'agent' && this.agentConnected() && this.currentAccount() && state === 'existing' && matched) {
      untracked(() => this.update({ step: 'achievement' }));
    }
  });
}
