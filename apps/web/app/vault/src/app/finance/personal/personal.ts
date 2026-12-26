import { Component, afterNextRender, computed, effect, inject, linkedSignal, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink, RouterOutlet } from '@angular/router';
import { budgetLinePeriod, type Ledger } from '@nive/finance';
import { Button, Card, Heading, LinkButton, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Navigation } from '@nive/web-angular/shared/navigation';

import { RecoveryReminder } from '../../vault/ceremony/recovery-reminder';
import { BringMovements, type ImportStep } from '../../onboarding/bring-movements/bring-movements';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { vaultErrorCode, vaultMessage } from '../../shared/vault/vault-messages';
import { PinRetirement } from '../../vault/pin-reset/pin-retirement/pin-retirement';
import { PinRecoveryReview } from '../../vault/pin-reset/pin-recovery-review/pin-recovery-review';
import { needsVaultReturn } from '../../vault/unlock/vault-return-screen';

import { PersonalActivityState } from './activity/personal-activity-state';
import { Accounts } from './accounts/accounts';
import { LedgerChanges, ledgerUpgradeMessage, personalConnectionError } from './ledger-changes';
import { Movements } from './movements/movements';
import { LocalImport } from './local-import/local-import';
import { LedgerStore } from './ledger-store';
import { legacyDestinationFragment, legacyTopic } from './personal-route';
import { PersonalState } from './personal-state';

@Component({
  selector: 'app-personal-finance',
  imports: [
    PinRetirement,
    PinRecoveryReview,
    RecoveryReminder,
    Accounts,
    Movements,
    LocalImport,
    BringMovements,
    NavigationHeading,
    Button,
    Card,
    Heading,
    LinkButton,
    RouterLink,
    RouterOutlet,
    Text,
  ],
  providers: [...vaultWorkspaceProviders('personal'), LedgerStore, LedgerChanges, PersonalState, PersonalActivityState],
  templateUrl: './personal.html',
})
export class PersonalFinance {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly navigation = inject(Navigation);

  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly rendered = signal(false);

  private initialDetectionStarted = false;
  private previouslyReady = false;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly store = inject(LedgerStore);
  protected readonly state = inject(PersonalState, { optional: true });

  protected readonly importResult = signal<{ accounts: boolean; movements: boolean; budgets: boolean } | null>(null);
  protected readonly busy = signal(false);
  protected readonly checkedVault = signal(false);
  protected readonly vaultNotice = signal('');
  protected readonly returnHeadingFocus = signal(false);
  protected readonly showGuidedImport = linkedSignal({
    source: () => ({ ready: this.store.ready(), requested: this.requested(), eligible: this.setup() === 'local' }),
    computation: ({ ready, requested, eligible }, previous) =>
      ready && requested === 'local' && (eligible || previous?.value === true),
  });

  protected readonly displayedVaultNotice = computed(() => {
    const notice = this.vaultNotice() || this.workspace.notice();

    return notice === vaultMessage('locked') ? '' : notice;
  });
  protected readonly indexRoute = computed(
    () => this.router.lastSuccessfulNavigation()?.finalUrl?.root.children['primary']?.segments.length === 1,
  );
  protected readonly fragment = computed(() => this.navigation.fragmentFocus().fragment);
  protected readonly requested = computed((): ImportStep | null => {
    const value = this.params()?.get('setup');

    return this.indexRoute() && (value === 'choose' || value === 'local') ? value : null;
  });
  protected readonly webSetup = computed(() => this.indexRoute() && this.params().get('setup') === 'web');
  protected readonly webStep = computed(() => {
    if (!this.webSetup()) {
      return null;
    }

    const ledger = this.store.ledger();

    if (!ledger) {
      return 'vault';
    }

    if (!ledger.accounts.length) {
      return 'account';
    }

    return ledger.movements.length ? 'done' : 'movement';
  });
  protected readonly webStepNumber = computed(() => {
    switch (this.webStep()) {
      case 'account':
        return 2;
      case 'movement':
      case 'done':
        return 3;
      default:
        return 1;
    }
  });
  protected readonly emptyWorkspace = computed(() => {
    const ledger = this.store.ledger();

    return Boolean(ledger && !ledger.accounts.length && !ledger.movements.length && !ledger.budgets.length);
  });
  protected readonly setup = computed(() => {
    const requested = this.requested();

    const guidedImport = requested === 'local' && this.params().get('entry') === 'welcome';

    if (!this.store.ready() || this.importResult() || (!this.emptyWorkspace() && !guidedImport)) {
      return null;
    }

    return requested;
  });
  protected readonly managedVaultLocked = computed(() => needsVaultReturn(this.workspace));

  protected readonly ledgerUpgradeMessage = ledgerUpgradeMessage;

  readonly returnVault = computed(() => this.workspace);
  readonly returnPending = computed(() => !this.checkedVault());
  readonly hideAppNavigation = computed(
    () => this.webSetup() || Boolean(this.workspace.privateResource.recovery.passphrase()),
  );

  focusAfterVaultReturn(): void {
    this.returnHeadingFocus.set(!this.fragment());
  }

  protected detectVault(): Promise<void> {
    this.checkedVault.set(false);

    return this.handle(() => this.store.detect()).finally(() => this.checkedVault.set(true));
  }

  protected showImportResult({ before, after }: { before: Ledger; after: Ledger }): void {
    const previous = new Set(before.budgets.map((line) => JSON.stringify(line)));
    const imported = after.budgets.find((line) => !previous.has(JSON.stringify(line)));

    if (imported) {
      this.state?.importedPeriod.set(budgetLinePeriod(imported));
    }

    this.importResult.set({
      accounts: JSON.stringify(before.accounts) !== JSON.stringify(after.accounts),
      movements: JSON.stringify(before.movements) !== JSON.stringify(after.movements),
      budgets: JSON.stringify(before.budgets) !== JSON.stringify(after.budgets),
    });
  }

  private async handle(action: () => void | Promise<void>): Promise<void> {
    if (this.busy()) {
      return;
    }

    this.busy.set(true);
    this.vaultNotice.set('');

    try {
      await action();
    } catch (error) {
      this.vaultNotice.set(
        personalConnectionError(error) || this.workspace.notice() || vaultMessage(vaultErrorCode(error)),
      );
    } finally {
      this.busy.set(false);
    }
  }

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly detectOnEntry = effect(() => {
    if (!this.rendered() || this.initialDetectionStarted || this.router.currentNavigation()) {
      return;
    }

    this.initialDetectionStarted = true;
    untracked(() => void this.detectVault());
  });

  private readonly redirectOldLinks = effect(() => {
    const fragment = this.fragment();
    const ledger = this.store.ledger();

    if (!fragment || this.webSetup() || this.requested() || this.router.currentNavigation()) {
      return;
    }

    const url = this.router.parseUrl(this.router.url);
    const segments = url.root.children['primary']?.segments;

    if (segments?.length !== 1 || segments[0].path !== 'personal') {
      return;
    }

    const topic = legacyTopic(fragment, ledger);

    if (topic) {
      untracked(
        () =>
          void this.router.navigate(['/personal', ...topic], {
            replaceUrl: true,
            queryParamsHandling: 'preserve',
            fragment: legacyDestinationFragment(topic, fragment),
          }),
      );
    }
  });

  private readonly finishWebSetup = effect(() => {
    if (this.webStep() === 'done' && !this.workspace.busy()) {
      untracked(() => void this.router.navigate(['/personal'], { replaceUrl: true }));
    }
  });

  private readonly focusOnLock = effect(() => {
    const ready = this.store.ready();

    if (this.previouslyReady && !ready) {
      this.state?.clear();
      this.importResult.set(null);
      this.returnHeadingFocus.set(false);
    }

    this.previouslyReady = ready;
  });
}
