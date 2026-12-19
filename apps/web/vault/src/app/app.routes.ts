import { inject } from '@angular/core';
import { Router, type Routes } from '@angular/router';
import { NotFound } from '@nive/web-angular/not-found/not-found';
import { entryGuard, fullGuard } from '@nive/web-angular/auth/session/navigation';

export const appRoutes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canActivate: [entryGuard],
    component: NotFound,
  },
  {
    path: 'vault/offline',
    loadComponent: () => import('./vault/offline/offline').then((feature) => feature.VaultOffline),
  },
  {
    path: 'household/invite',
    loadComponent: () => import('./household/join/household-join').then((m) => m.HouseholdJoin),
  },
  {
    path: '',
    canActivateChild: [fullGuard],
    loadComponent: () =>
      import('./layouts/authenticated-layout/authenticated-layout').then((m) => m.AuthenticatedLayout),
    children: [
      {
        path: 'db-example/vault',
        pathMatch: 'full',
        redirectTo: ({ queryParams }) => inject(Router).createUrlTree(['/vault'], { queryParams }),
      },
      { path: 'db-example', pathMatch: 'full', redirectTo: 'vault' },
      { path: 'home', data: { personalVault: true }, loadComponent: () => import('./home/home').then((m) => m.Home) },
      {
        path: 'personal',
        data: { personalVault: true, offlinePersonal: true, backedSample: true },
        loadComponent: () => import('./finance/personal/personal').then((m) => m.PersonalFinance),
      },
      {
        path: 'household',
        data: { householdVault: true, backedSample: true },
        loadComponent: () => import('./household/household').then((m) => m.Household),
      },
      {
        path: 'welcome',
        pathMatch: 'full',
        data: { personalVault: true, backedSample: true },
        loadComponent: () => import('./onboarding/welcome/welcome').then((m) => m.Welcome),
      },
      {
        path: 'welcome/agent',
        data: { personalVault: true },
        loadComponent: () => import('./onboarding/agent/agent-setup').then((m) => m.AgentSetupPage),
      },
      {
        path: 'vault/pairing',
        loadComponent: () => import('./vault/pairing/pairing').then((m) => m.VaultPairing),
      },
      {
        path: 'vault/passkeys',
        loadComponent: () => import('./vault/passkeys/passkeys').then((m) => m.UnlockPasskeys),
      },
      { path: 'vault', loadChildren: () => import('./vault/vault-routes').then((m) => m.vaultRoutes) },
    ],
  },
  { path: '**', component: NotFound },
];
