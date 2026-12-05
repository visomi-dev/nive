import type { Routes } from '@angular/router';

import { VaultPage } from './vault-page';
import { VaultUnlock } from './unlock/vault-unlock';
import { vaultUnlockTargetGuard } from './unlock/vault-unlock-target';
import { VaultShell } from './vault-shell';

export const vaultRoutes: Routes = [
  {
    path: '',
    component: VaultShell,
    data: { backedSample: true },
    // Load both views on entry so an open vault can still be locked and unlocked offline.
    children: [
      { path: '', pathMatch: 'full', component: VaultPage },
      {
        path: 'unlock',
        component: VaultUnlock,
        data: { vaultUnlock: true },
        canActivate: [vaultUnlockTargetGuard],
        runGuardsAndResolvers: 'always',
      },
    ],
  },
];
