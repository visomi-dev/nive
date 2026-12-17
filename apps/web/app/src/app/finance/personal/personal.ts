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
import { budgetLinePeriod, type BudgetPeriod, type Ledger } from '@nive/finance';

import { BringMovements, type ImportStep } from '../../onboarding/bring-movements/bring-movements';
import { BrowserTelemetry } from '../../observability/browser-telemetry';
import { Navigation } from '../../shared/navigation';
import { NavigationHeading } from '../../shared/navigation-heading';
import { VaultWorkspace } from '../../db/vault-workspace';
import { vaultWorkspaceProviders } from '../../db/vault-workspace-providers';
import { vaultErrorCode, vaultMessage, vaultOpenFailed } from '../../shared/vault/vault-messages';
import { LoadingSkeleton, Button, Card, Field, Heading, LinkButton, PinInput, Text } from '../../ui';

import { Accounts } from './accounts/accounts';
import { Budgets } from './budgets/budgets';
import { LedgerChanges, ledgerUpgradeMessage } from './ledger-changes';
import { Movements } from './movements/movements';
import { LocalImport } from './local-import/local-import';
import { LedgerStore } from './ledger-store';
import { Shopping } from './shopping/shopping';
import { TodaySummary } from './today/today-summary';

@Component({
  selector: 'app-personal-finance',
  imports: [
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
  private readonly telemetry = inject(BrowserTelemetry, { optional: true });

  private readonly pinControl = viewChild<PinInput>('localPin');

  private readonly vaultFocus = signal(false);
  private readonly params = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly rendered = signal(false);

  private readonly vaultButton = viewChild<ElementRef<HTMLButtonElement>>('vaultButton');

  private initialDetectionStarted = false;
  private openedAccounts = false;
  private openedTransactions = false;
  private openedShopping = false;

  protected readonly workspace = inject(VaultWorkspace);
  protected readonly store = inject(LedgerStore);

  protected readonly importResult = signal<{ accounts: boolean; movements: boolean; budgets: boolean } | null>(null);
  protected readonly importedPeriod = signal<BudgetPeriod | null>(null);
  protected readonly busy = signal(false);
  protected readonly checkedVault = signal(false);
  protected readonly feedback = signal(false);
  protected readonly vaultNotice = signal('');
  protected readonly pinDraft = signal('');
  protected readonly pinError = signal('');
  protected readonly month = signal('');

  protected readonly fragment = computed(() => this.navigation.fragmentFocus().fragment);
  protected readonly usePin = computed(() => this.store.unlockMethod() === 'pin-argon2id');
  protected readonly requested = computed((): ImportStep | null => {
    const value = this.params()?.get('setup');

    return value === 'choose' || value === 'local' ? value : null;
  });
  protected readonly webSetup = computed(() => this.params().get('setup') === 'web');
  protected readonly setupDestination = computed(() => (this.webSetup() ? 'web' : this.requested()));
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

    return ledger
      ? !ledger.accounts.length && !ledger.movements.length && !ledger.budgets.length
      : this.store.configured() === false;
  });
  protected readonly setup = computed(() => {
    const requested = this.requested();

    const guidedImport = requested === 'local' && this.params().get('entry') === 'welcome';

    if (this.importResult() || (!this.emptyWorkspace() && !guidedImport)) {
      return null;
    }

    return requested;
  });

  protected readonly ledgerUpgradeMessage = ledgerUpgradeMessage;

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
    this.feedback.set(false);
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
    this.feedback.set(false);
    this.vaultNotice.set('');

    try {
      await action();
    } catch (error) {
      if (vaultErrorCode(error) === 'revision-conflict') {
        this.vaultNotice.set(vaultMessage('revision-conflict'));
      }

      this.feedback.set(true);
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

  private readonly recordVisibleFeatures = afterRenderEffect(() => {
    const step = this.webStep();
    const ledger = this.store.ledger();

    if (!ledger || this.setup()) {
      return;
    }

    if (step !== 'movement' && !this.openedAccounts) {
      this.openedAccounts = true;
      this.telemetry?.usage('accounts_opened');
    }

    if (step !== 'account' && !this.openedTransactions) {
      this.openedTransactions = true;
      this.telemetry?.usage('transactions_opened');
    }

    if (this.webSetup() || this.openedShopping) {
      return;
    }

    this.openedShopping = true;
    this.telemetry?.usage('shopping_opened');
  });

  private readonly focusVaultControl = afterRenderEffect({
    write: () => {
      if (!this.vaultFocus() || this.busy()) {
        return;
      }

      const control = this.pinControl() ?? this.vaultButton()?.nativeElement;

      this.vaultFocus.set(false);
      control?.focus();
    },
  });
}
