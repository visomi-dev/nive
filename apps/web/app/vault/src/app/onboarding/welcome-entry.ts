import { Service, afterRenderEffect, computed, inject, signal } from '@angular/core';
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
  private readonly restorePersonal = signal(false);

  readonly state = computed(() => {
    const discovery = this.discovery();
    const workspace = this.workspace;

    if (discovery !== 'verified') {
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

    if (workspace.canInitialize() || workspace.privateResource.recovery.recoveryDownload()) {
      return 'pending-setup';
    }

    if (!workspace.vaultReady()) {
      return 'locked';
    }

    if (this.store.upgradeRequired()) {
      return 'upgrade-required';
    }

    if (workspace.privateResource.conflict()) {
      return 'unavailable';
    }

    if (workspace.privateResource.pending()) {
      return 'pending-sync';
    }

    if (!workspace.privateResource.synchronized()) {
      return 'unavailable';
    }

    const ledger = this.store.ledger();

    if (!ledger) {
      return 'corrupt';
    }

    return isEmptyOnboardingLedger(ledger) ? 'empty' : 'existing';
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

  resumePersonal(): void {
    this.discovery.set('checking');
    this.restorePersonal.set(true);
  }

  private readonly restoreAfterRender = afterRenderEffect(() => {
    if (!this.restorePersonal()) {
      return;
    }

    this.restorePersonal.set(false);
    void this.detect();
  });
}

export function welcomeEntryIssue(state: ReturnType<WelcomeEntry['state']>): string {
  switch (state) {
    case 'upgrade-required':
      return ledgerUpgradeMessage();
    case 'corrupt':
      return $localize`:@@guidedLedgerCorrupt:We couldn't open your data on this device. Try syncing again.`;
    case 'pending-sync':
      return $localize`:@@guidedPendingSync:Sync your vault to continue.`;
    case 'unavailable':
      return $localize`:@@guidedUnavailable:Your vault is unavailable right now.`;
    default:
      return '';
  }
}
