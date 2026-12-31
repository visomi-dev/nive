import { Service, computed, inject, signal } from '@angular/core';
import type { Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { VaultWorkspace } from '../db/vault-workspace';
import { ledgerUpgradeMessage } from '../finance/personal/ledger-changes';
import { LedgerStore } from '../finance/personal/ledger-store';
import { vaultErrorCode, vaultMessage } from '../shared/vault/vault-messages';

export function isEmptyOnboardingLedger(ledger: Ledger): boolean {
  return Object.entries(ledger).every(
    ([key, value]) => key === 'version' || value === undefined || (Array.isArray(value) && value.length === 0),
  );
}

@Service({ autoProvided: false })
export class WelcomeEntry {
  private readonly workspace = inject(VaultWorkspace);
  private readonly store = inject(LedgerStore);

  private readonly discovery = signal<'checking' | 'verified' | 'unavailable' | 'corrupt' | 'household'>('checking');

  readonly hasHousehold = computed(() => this.discovery() === 'verified' && this.workspace.hasDiscoveredHousehold());
  readonly state = computed(() => {
    const discovery = this.discovery();
    const workspace = this.workspace;

    if (discovery !== 'verified' && !(discovery === 'unavailable' && workspace.vaultReady())) {
      return discovery;
    }

    if (!workspace.bindingLoaded()) {
      return 'unavailable';
    }

    if (!workspace.target()) {
      return workspace.pendingPersonalSetup() ? 'pending-setup' : 'new';
    }

    if (!workspace.objectBackups()) {
      return 'unavailable';
    }

    if (workspace.canInitialize() || workspace.privateResource.recovery.passphrase()) {
      return 'pending-setup';
    }

    if (!workspace.vaultReady()) {
      return 'locked';
    }

    return this.openedState(workspace);
  });
  readonly homeIssue = computed(() => {
    const state = this.state();
    const ledger = this.store.ledger();

    // Welcome waits for confirmation before advancing setup. Home can read a usable local ledger meanwhile.
    return state === 'pending-sync' && ledger && !isEmptyOnboardingLedger(ledger) ? '' : welcomeEntryIssue(state);
  });

  async detect(): Promise<void> {
    try {
      await this.workspace.detectPersonal(true);

      this.discovery.set('verified');
    } catch (error) {
      this.discovery.set(error instanceof VaultError && error.code === 'corrupt' ? 'corrupt' : 'unavailable');
    }
  }

  async unlock(value: string): Promise<string> {
    const pin = this.workspace.showPin() ? new TextEncoder().encode(value) : undefined;

    try {
      await this.store.open(pin);

      return '';
    } catch (error) {
      return vaultMessage(vaultErrorCode(error));
    } finally {
      pin?.fill(0);
    }
  }

  handoffToHousehold(): void {
    // The two workspaces share custody. Keep only one selected vault view at a time.
    this.workspace.releaseView();
    this.discovery.set('household');
  }

  private openedState(workspace: VaultWorkspace) {
    if (this.store.upgradeRequired()) {
      return 'upgrade-required';
    }

    if (workspace.privateResource.conflict()) {
      return 'unavailable';
    }

    if (workspace.privateResource.pending()) {
      return 'pending-sync';
    }

    const ledger = this.store.ledger();

    const synchronized = workspace.privateResource.synchronized();

    if (!ledger) {
      return synchronized ? 'corrupt' : 'unavailable';
    }

    if (!isEmptyOnboardingLedger(ledger)) {
      return 'existing';
    }

    return synchronized ? 'empty' : 'checking';
  }
}

export function welcomeEntryIssue(state: ReturnType<WelcomeEntry['state']>): string {
  switch (state) {
    case 'upgrade-required':
      return ledgerUpgradeMessage();
    case 'corrupt':
      return $localize`:@@guidedLedgerCorrupt:We couldn't open your data on this device. Try syncing again.`;
    case 'pending-sync':
      return $localize`:@@guidedPendingSync:Sync your data to continue.`;
    case 'unavailable':
      return $localize`:@@guidedUnavailable:Your data is unavailable right now.`;
    default:
      return '';
  }
}
