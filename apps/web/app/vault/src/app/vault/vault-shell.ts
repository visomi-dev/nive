import { Component, computed, effect, inject, untracked } from '@angular/core';
import { ActivatedRoute, Router, RouterOutlet, RouterLink } from '@angular/router';
import { Link } from '@nive/web-angular/ui';

import { VaultWorkspace } from '../db/vault-workspace';
import { vaultWorkspaceProviders } from '../db/vault-workspace-providers';

import { vaultUnlockReturn } from './unlock/vault-unlock-target';
import { VaultNavigation } from './vault-navigation';

@Component({
  selector: 'app-vault-shell',
  imports: [RouterOutlet, RouterLink, Link],
  providers: vaultWorkspaceProviders,
  templateUrl: './vault-shell.html',
})
export class VaultShell {
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(VaultNavigation);

  protected readonly workspace = inject(VaultWorkspace);

  readonly hideAppNavigation = computed(
    () =>
      (this.router.lastSuccessfulNavigation()?.finalUrl?.root.children['primary']?.segments[1]?.path === 'unlock' &&
        this.route.firstChild?.snapshot.data['vaultUnlock'] === true) ||
      this.workspace.canInitialize() ||
      Boolean(this.workspace.privateResource.recovery.passphrase()),
  );
  readonly returnVault = computed(() => {
    const params = this.router.lastSuccessfulNavigation()?.finalUrl?.queryParamMap ?? this.route.snapshot.queryParamMap;

    if (this.route.firstChild?.snapshot.data['vaultUnlock'] !== true || params.has('tenantId')) {
      return null;
    }

    return this.workspace;
  });

  private readonly showWorkspaceOrUnlock = effect(() => {
    if (this.workspace.busy() || !this.workspace.bindingLoaded()) {
      return;
    }

    const locked = this.workspace.enrolled() && this.workspace.hasBinding() && !this.workspace.vaultReady();
    const onUnlockPage = this.route.firstChild?.snapshot.data['vaultUnlock'] === true;

    const target = this.workspace.target();

    if (this.returnVault()) {
      if (this.workspace.vaultReady() || !this.workspace.enrolled()) {
        const parameters = this.route.snapshot.queryParamMap;
        const destination = vaultUnlockReturn(parameters.get('returnTo')) ?? '/home';

        untracked(() => void this.router.navigateByUrl(destination, { replaceUrl: true }));
      }

      return;
    }

    if (target && (locked || this.workspace.canUnlockPin()) && locked !== onUnlockPage) {
      untracked(() => void this.navigation.switchView(locked, target));
    }
  });
}
