import { Component, effect, inject, untracked } from '@angular/core';
import { ActivatedRoute, RouterOutlet } from '@angular/router';

import { ExampleWorkspace } from '../db/example-workspace';
import { exampleWorkspaceProviders } from '../db/example-workspace-providers';

import { VaultNavigation } from './vault-navigation';

@Component({
  selector: 'app-vault-shell',
  imports: [RouterOutlet],
  providers: exampleWorkspaceProviders,
  templateUrl: './vault-shell.html',
})
export class VaultShell {
  private readonly route = inject(ActivatedRoute);
  private readonly navigation = inject(VaultNavigation);
  private readonly workspace = inject(ExampleWorkspace);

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
