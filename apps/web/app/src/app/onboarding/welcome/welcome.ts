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
} from '@angular/core';
import { Router, RouterLink, type UrlCreationOptions } from '@angular/router';

import { Session } from '../../auth/session/session';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { LedgerDay } from '../../finance/personal/ledger-day';
import { ledgerUpgradeMessage } from '../../finance/personal/ledger-changes';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { NavigationHeading } from '../../shared/navigation-heading';
import { vaultErrorCode, vaultMessage } from '../../shared/vault/vault-messages';
import { Alert, Button, Card, Field, Heading, LinkButton, PinInput, Radio, RadioCard, Text } from '../../ui';
import { VaultCeremony } from '../../vault/ceremony/vault-ceremony';
import { WelcomeEntry } from '../welcome-entry';

import { WelcomeArt } from './welcome-art/welcome-art';
import { hasWelcomeSave, saveWelcomeBudget, welcomeBudgetScope } from './welcome-budget';
import { defaultCheckpoint, readCheckpoint, writeCheckpoint, type WelcomeCheckpoint } from './welcome-checkpoint';
import { guidedChoices, guidedTitles, type ChoiceStep } from './welcome-choices';

@Component({
  selector: 'app-welcome',
  imports: [
    Alert,
    Button,
    Card,
    Field,
    Heading,
    LinkButton,
    NavigationHeading,
    NgTemplateOutlet,
    PinInput,
    Radio,
    RadioCard,
    RouterLink,
    Text,
    VaultCeremony,
    WelcomeArt,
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

  private readonly rendered = signal(false);

  private readonly ownerId = this.session.user()?.id;

  private started = false;

  protected readonly workspace = inject(VaultWorkspace);

  protected readonly draft = signal<WelcomeCheckpoint | null>(null);
  protected readonly hasCheckpoint = signal(false);
  protected readonly operation = signal<'secure' | 'save' | 'navigate' | null>(null);
  protected readonly error = signal('');
  protected readonly unlockPin = signal('');
  protected readonly unlockError = signal('');

  protected readonly state = this.entry.state;
  protected readonly vaultIssue = computed(() => {
    switch (this.state()) {
      case 'upgrade-required':
        return ledgerUpgradeMessage();
      case 'corrupt':
        return $localize`:@@guidedLedgerCorrupt:Nive couldn’t read your ledger.`;
      case 'pending-sync':
        return $localize`:@@guidedPendingSync:Sync your vault to continue.`;
      case 'unavailable':
        return $localize`:@@guidedUnavailable:Your vault is unavailable right now.`;
      default:
        return '';
    }
  });
  protected readonly setupPin = computed(
    () => this.workspace.capabilities.prf() === 'unavailable' || this.draft()?.security === 'pin',
  );
  protected readonly completion = computed(() => {
    const draft = this.draft();

    return Boolean(
      draft?.goal === 'spend' &&
      (draft.step === 'secure' || draft.step === 'achievement') &&
      this.state() === 'existing' &&
      hasWelcomeSave(this.store.ledger(), draft.saveId),
    );
  });
  protected readonly scope = computed(() =>
    welcomeBudgetScope(this.locale, this.today(), this.store.ledger(), this.draft()?.saveId),
  );

  protected readonly titles = guidedTitles;
  protected readonly choices = guidedChoices(this.locale);
  protected readonly number = { goal: 1, method: 2, shape: 3, secure: 4, achievement: 5 };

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
        if (draft.method === 'agent') {
          void this.leave('/welcome/agent');
        } else {
          this.update({ step: 'shape' });
        }

        break;
      case 'shape':
        this.update({ step: 'secure' });
        break;
      case 'secure':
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

    this.error.set('');
    this.update({ step });
  }

  protected retry(): void {
    this.error.set('');
    void this.entry.detect();
  }

  protected async unlock(event?: Event): Promise<void> {
    event?.preventDefault();

    const value = this.unlockPin();
    const pin = this.workspace.showPin() ? new TextEncoder().encode(value) : undefined;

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

  protected finish(): void {
    void this.leave('/home');
  }

  private update(patch: Partial<WelcomeCheckpoint>): void {
    const current = this.draft();

    if (!current || !this.view || !this.ownerId || !this.currentAccount()) {
      return;
    }

    const draft = { ...current, ...patch };

    writeCheckpoint(this.view, this.ownerId, draft);
    this.hasCheckpoint.set(true);
    this.draft.set(draft);
  }

  private currentAccount(): boolean {
    return !this.destroyRef.destroyed && this.session.full() && this.session.user()?.id === this.ownerId;
  }

  private async leave(path: string, extras?: UrlCreationOptions): Promise<void> {
    this.operation.set('navigate');

    const navigated = await this.router.navigateByUrl(this.router.createUrlTree([path], extras), { replaceUrl: true });

    if (navigated && this.view && this.ownerId) {
      if (readCheckpoint(this.view, this.ownerId)?.saveId === this.draft()?.saveId) {
        writeCheckpoint(this.view, this.ownerId, null);
      }
    } else {
      this.operation.set(null);
    }
  }

  private async secure(): Promise<void> {
    this.operation.set('secure');

    try {
      await this.workspace.startPersonalSetup();
    } catch {
      this.error.set($localize`:@@guidedSetupFailed:Couldn’t start vault setup. Try again.`);
    } finally {
      this.operation.set(null);
    }
  }

  private async save(draft: WelcomeCheckpoint): Promise<void> {
    this.operation.set('save');

    try {
      await saveWelcomeBudget(this.store, draft, this.today(), () => this.currentAccount());
    } catch {
      this.error.set($localize`:@@guidedSaveFailed:Couldn’t save your budget. Try again.`);
    } finally {
      this.operation.set(null);
    }
  }

  private completeWithoutBudget(draft: WelcomeCheckpoint): void {
    if (draft.method === 'import') {
      void this.leave('/personal', { queryParams: { setup: 'local', entry: 'welcome' } });
    } else if (draft.goal === 'saving') {
      void this.leave('/personal', { queryParams: { setup: 'savings' }, fragment: 'personal-account-form' });
    } else {
      void this.leave('/personal', { fragment: 'personal-accounts' });
    }
  }

  private resolveExisting(draft: WelcomeCheckpoint, saved: boolean): void {
    if (!saved) {
      this.finish();

      return;
    }

    this.error.set('');

    if (draft.method === 'import') {
      void this.leave('/personal', { queryParams: { setup: 'local', entry: 'welcome' } });
    } else if (draft.step !== 'achievement') {
      this.update({ step: 'achievement' });
    }
  }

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
    const available = this.workspace.canInitialize();
    const usePin = this.setupPin();

    if (available) {
      untracked(() => this.workspace.selectPinSetup(usePin));
    }
  });

  private readonly advanceWhenReady = effect(() => {
    const draft = this.draft();
    const state = this.state();
    const saved = this.completion();
    const failed = this.error();
    const operation = this.operation();
    const vaultBusy = this.workspace.busy();
    const hasTarget = this.workspace.target();
    const canWrite = this.workspace.canWriteObject();

    if (!draft || operation || vaultBusy || !this.currentAccount()) {
      return;
    }

    untracked(() => {
      if (state === 'existing') {
        this.resolveExisting(draft, saved);

        return;
      }

      if (draft.step === 'achievement' && (state === 'new' || state === 'empty')) {
        this.update(defaultCheckpoint(crypto.randomUUID()));

        return;
      }

      if (failed || draft.step !== 'secure') {
        return;
      }

      if (!hasTarget && (state === 'new' || state === 'pending-setup')) {
        void this.secure();
      } else if (state === 'empty') {
        if (draft.goal === 'spend' && canWrite) {
          void this.save(draft);
        } else if (draft.goal !== 'spend') {
          this.completeWithoutBudget(draft);
        }
      }
    });
  });
}
