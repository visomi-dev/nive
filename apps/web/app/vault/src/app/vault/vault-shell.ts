import { Component, effect, inject, untracked } from '@angular/core';
import { ActivatedRoute, RouterOutlet, RouterLink } from '@angular/router';
import { Link } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';

import { VaultNavigation } from './vault-navigation';

@Component({
  selector: 'app-vault-shell',
  imports: [RouterOutlet, RouterLink, Link],
  providers: vaultWorkspaceProviders,
  templateUrl: './vault-shell.html',
})
export class VaultShell {
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(VaultNavigation);

  protected readonly workspace = inject(VaultWorkspace);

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
