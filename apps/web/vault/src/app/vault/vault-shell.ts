import { DOCUMENT } from '@angular/common';
import { Component, afterNextRender, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, RouterOutlet, RouterLink } from '@angular/router';
import { webOrigin } from '@nive/web-angular/shared/web-surface';
import { Button, Link, Text } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';
import { legacyVaultOrigin } from '../shared/vault/custody-migration';

import { VaultNavigation } from './vault-navigation';

@Component({
  selector: 'app-vault-shell',
  imports: [RouterOutlet, RouterLink, Button, Link, Text],
  providers: vaultWorkspaceProviders,
  templateUrl: './vault-shell.html',
})
export class VaultShell {
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(VaultNavigation);
  private readonly document = inject(DOCUMENT);

  protected readonly workspace = inject(VaultWorkspace);

  protected readonly migrationDomain = signal('');
  protected readonly migrationAvailable = signal(false);
  protected readonly copying = signal(false);
  protected readonly copyFailed = signal(false);

  protected async migrate(): Promise<void> {
    this.copying.set(true);
    this.copyFailed.set(false);

    try {
      const copied = await this.workspace.migrateCustody();

      this.copyFailed.set(!copied);
    } finally {
      this.copying.set(false);
    }
  }

  private readonly detectLegacy = afterNextRender(() => {
    const auth = webOrigin(this.document, 'auth-origin');

    this.migrationDomain.set(auth ? new URL(auth).hostname.split('.').slice(1).join('.') : '');
    this.migrationAvailable.set(Boolean(legacyVaultOrigin(this.document)));
  });

  private readonly showWorkspaceOrUnlock = effect(() => {
    if (this.workspace.busy() || !this.workspace.bindingLoaded()) {
      return;
    }

    const locked = this.workspace.enrolled() && this.workspace.hasBinding() && !this.workspace.vaultReady();
    const onUnlockPage = this.route.firstChild?.snapshot.data['vaultUnlock'] === true;

    const target = this.workspace.target();

    if (target && (locked || this.workspace.canUnlockPin()) && locked !== onUnlockPage) {
      untracked(() => void this.navigation.switchView(locked, target));
    }
  });
}
