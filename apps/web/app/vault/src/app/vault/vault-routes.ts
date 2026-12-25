import { inject } from '@angular/core';
import { RedirectCommand, Router, type CanActivateFn, type Routes } from '@angular/router';

import { VaultPage } from './vault-page';
import { VaultUnlock } from './unlock/vault-unlock';
import { vaultUnlockTargetGuard } from './unlock/vault-unlock-target';
import { VaultShell } from './vault-shell';
import { legacyVaultSection } from './vault-selection';

const vaultSectionRedirect: CanActivateFn = (route) => {
  const router = inject(Router);
  const path = legacyVaultSection(route.fragment);

  if (!path) {
    return true;
  }

  return new RedirectCommand(router.createUrlTree(['/vault', path], { queryParams: route.queryParams }), {
    replaceUrl: true,
  });
};

export const vaultRoutes: Routes = [
  {
    path: '',
    component: VaultShell,
    data: { backedSample: true },
    // Load both views on entry so an open vault can still be locked and unlocked offline.
    children: [
      {
        path: '',
        pathMatch: 'full',
        component: VaultPage,
        canActivate: [vaultSectionRedirect],
        runGuardsAndResolvers: 'always',
      },
      { path: 'devices', component: VaultPage, data: { vaultSection: 'devices' } },
      { path: 'words', component: VaultPage, data: { vaultSection: 'words' } },
      { path: 'delete', component: VaultPage, data: { vaultSection: 'delete' } },
      {
        path: 'devices/unlock',
        component: VaultUnlock,
        data: { vaultUnlock: true, vaultSection: 'devices' },
        canActivate: [vaultUnlockTargetGuard],
        runGuardsAndResolvers: 'always',
      },
      {
        path: 'words/unlock',
        component: VaultUnlock,
        data: { vaultUnlock: true, vaultSection: 'words' },
        canActivate: [vaultUnlockTargetGuard],
        runGuardsAndResolvers: 'always',
      },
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
