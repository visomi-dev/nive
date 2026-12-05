import { Component, afterNextRender, computed, effect, inject, signal, untracked } from '@angular/core';
import { Router, RouterLink } from '@angular/router';

import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { LedgerStore } from '../finance/personal/ledger-store';
import { NavigationHeading } from '../shared/navigation-heading';
import { Heading, LinkButton, Text } from '../ui';

@Component({
  selector: 'app-home',
  imports: [Heading, LinkButton, NavigationHeading, RouterLink, Text],
  providers: [...vaultWorkspaceProviders, LedgerStore],
  templateUrl: './home.html',
})
export class Home {
  private readonly router = inject(Router);
  private readonly workspace = inject(VaultWorkspace);
  private readonly store = inject(LedgerStore);

  private readonly checked = signal(false);
  private readonly rendered = signal(false);

  private initialDetectionStarted = false;

  protected readonly showSetup = computed(() => {
    if (!this.checked() || !this.workspace.bindingLoaded()) {
      return false;
    }

    if (!this.workspace.target()) {
      return true;
    }

    const ledger = this.store.ledger();
    const loaded = this.workspace.privateResource.synchronized();

    return Boolean(
      loaded &&
      ledger &&
      !ledger.accounts.length &&
      !ledger.movements.length &&
      !ledger.budgets.length &&
      !ledger.imports.length,
    );
  });
  protected readonly showUnlock = computed(() => Boolean(this.workspace.target()) && !this.workspace.vaultReady());

  private async detect(): Promise<void> {
    try {
      await this.store.detect();

      this.checked.set(true);
    } catch {
      // An unavailable directory cannot establish that the account is empty.
    }
  }

  private readonly initialize = afterNextRender(() => this.rendered.set(true));

  private readonly detectOnEntry = effect(() => {
    if (!this.rendered() || this.initialDetectionStarted || this.router.currentNavigation()) {
      return;
    }

    this.initialDetectionStarted = true;
    untracked(() => void this.detect());
  });
}
