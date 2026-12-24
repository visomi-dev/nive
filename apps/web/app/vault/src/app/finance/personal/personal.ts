import {
  Component,
  afterNextRender,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type { ElementRef } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { budgetLinePeriod, ledgerMovementCapacity, type BudgetPeriod, type Ledger } from '@nive/finance';
import { Alert, LoadingSkeleton, Button, Card, Field, Heading, LinkButton, PinInput, Text } from '@nive/web-angular/ui';
import { NavigationHeading } from '@nive/web-angular/shared/navigation-heading';
import { Navigation } from '@nive/web-angular/shared/navigation';

import { RecoveryReminder } from '../../vault/ceremony/recovery-reminder';
import { BringMovements, type ImportStep } from '../../onboarding/bring-movements/bring-movements';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { vaultErrorCode, vaultMessage, vaultOpenFailed } from '../../shared/vault/vault-messages';
import { PinRetirement } from '../../vault/pin-reset/pin-retirement/pin-retirement';
import { PinRecoveryReview } from '../../vault/pin-reset/pin-recovery-review/pin-recovery-review';
import { needsVaultReturn } from '../../vault/unlock/vault-return-screen';

import { Accounts } from './accounts/accounts';
import { Budgets } from './budgets/budgets';
import { LedgerChanges, ledgerUpgradeMessage, personalConnectionError } from './ledger-changes';
import { Movements } from './movements/movements';
import { LocalImport } from './local-import/local-import';
import { LedgerStore } from './ledger-store';
import { Shopping } from './shopping/shopping';
import { TodaySummary } from './today/today-summary';

@Component({
  selector: 'app-personal-finance',
  imports: [
    PinRetirement,
    PinRecoveryReview,
    RecoveryReminder,
    Alert,
    LoadingSkeleton,
    TodaySummary,
    Accounts,
    Budgets,
    Shopping,
    Movements,
    LocalImport,
    BringMovements,
    NavigationHeading,
    Button,
    Card,
    Field,
    Heading,
    LinkButton,
    PinInput,
    RouterLink,
    Text,
  ],
  providers: [...vaultWorkspaceProviders, LedgerStore, LedgerChanges],
  templateUrl: './personal.html',
})
export class PersonalFinance {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly navigation = inject(Navigation);

  private readonly pinControl = viewChild<PinInput>('localPin');

  private readonly vaultFocus = signal(false);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly rendered = signal(false);

  private readonly vaultButton = viewChild<ElementRef<HTMLButtonElement>>('vaultButton');

  private initialDetectionStarted = false;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly store = inject(LedgerStore);

  protected readonly importResult = signal<{ accounts: boolean; movements: boolean; budgets: boolean } | null>(null);
  protected readonly importedPeriod = signal<BudgetPeriod | null>(null);
  protected readonly busy = signal(false);
  protected readonly checkedVault = signal(false);
  protected readonly vaultNotice = signal('');
  protected readonly pinDraft = signal('');
  protected readonly pinError = signal('');
  protected readonly month = signal('');
  protected readonly returnHeadingFocus = signal(false);

  protected readonly fragment = computed(() => this.navigation.fragmentFocus().fragment);
  protected readonly movementCapacity = computed(() =>
    ledgerMovementCapacity(this.store.ledger()?.movements.length ?? 0),
  );
  protected readonly usePin = computed(() => this.store.unlockMethod() === 'pin-argon2id');
  protected readonly requested = computed((): ImportStep | null => {
    const value = this.params()?.get('setup');

    return value === 'choose' || value === 'local' ? value : null;
  });
  protected readonly webSetup = computed(() => this.params().get('setup') === 'web');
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

  readonly returnVault = computed(() => (this.webSetup() ? null : this.workspace));
  protected readonly managedVaultLocked = computed(() => {
    const workspace = this.returnVault();

    return workspace ? needsVaultReturn(workspace) : false;
  });

  protected readonly ledgerUpgradeMessage = ledgerUpgradeMessage;

  readonly returnPending = computed(() => !this.checkedVault());
  readonly hideAppNavigation = computed(
    () => this.webSetup() || Boolean(this.workspace.privateResource.recovery.passphrase()),
  );

  focusAfterVaultReturn(): void {
    if (this.fragment()) {
      return;
    }

    if (this.navigation.headingFocus() || this.navigation.documentHeadingFocus()) {
      this.returnHeadingFocus.set(true);

      return;
    }

    this.vaultFocus.set(true);
  }

  protected open(event?: Event): Promise<void> {
    event?.preventDefault();

    return this.handle(async () => {
      const usePin = this.usePin();
      const value = this.pinDraft();
      const pin = usePin ? new TextEncoder().encode(value) : undefined;

      this.updatePin('');
      this.vaultNotice.set('');

      try {
        await this.store.open(pin);

        this.vaultFocus.set(!this.fragment());
      } catch (error) {
        const code = vaultErrorCode(error);

        if (usePin && code === 'pin-retry') {
          this.pinError.set(vaultMessage(code));
        } else {
          this.vaultNotice.set(vaultMessage(code, vaultOpenFailed));
        }

        this.vaultFocus.set(this.usePin());
      } finally {
        pin?.fill(0);
      }
    });
  }

  protected updatePin(value: string): void {
    this.pinDraft.set(value);
    this.pinError.set('');
  }

  protected detectVault(): Promise<void> {
    return this.handle(() => this.store.detect()).finally(() => this.checkedVault.set(true));
  }

  protected lock(): void {
    this.store.lock();
    this.importResult.set(null);
    this.importedPeriod.set(null);
    this.vaultNotice.set('');
    this.vaultFocus.set(true);
  }

  protected showImportResult({ before, after }: { before: Ledger; after: Ledger }): void {
    const previous = new Set(before.budgets.map((line) => JSON.stringify(line)));
    const imported = after.budgets.find((line) => !previous.has(JSON.stringify(line)));

    if (imported) {
      this.importedPeriod.set(budgetLinePeriod(imported));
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

  private readonly finishWebSetup = effect(() => {
    if (this.webStep() === 'done' && !this.workspace.busy()) {
      untracked(() => void this.router.navigate(['/personal'], { replaceUrl: true }));
    }
  });

  private readonly focusVaultControl = afterRenderEffect({
    write: () => {
      if (!this.vaultFocus() || this.busy()) {
        return;
      }

      const pin = this.pinControl();
      const lockButton = this.vaultButton()?.nativeElement;

      this.vaultFocus.set(false);

      // The ledger can render before unlock settles, so the user may already be editing it.
      if (pin) {
        pin.focus();
      } else if (lockButton && lockButton.ownerDocument.activeElement === lockButton.ownerDocument.body) {
        lockButton.focus();
      }
    },
  });
}
