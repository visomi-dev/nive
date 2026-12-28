import type { Routes } from '@angular/router';
import { NotFound } from '@nive/web-angular/not-found/not-found';
import { entryGuard, fullGuard } from '@nive/web-angular/auth/session/navigation';

import { loadHome, loadHomeLayout } from './home/opening/home-loaders';
import { householdMatcher } from './household/household-route';

export const appRoutes: Routes = [
  {
    path: 'vault/google-confirm',
    loadComponent: () => import('./vault/google-confirm/google-confirm').then((m) => m.GoogleConfirmPasskey),
  },
  {
    path: 'vault/change-proof',
    loadComponent: () => import('./vault/change-proof/confirm-change').then((m) => m.ConfirmChange),
  },
  {
    path: 'passkey/sign-up',
    data: { signup: true },
    loadComponent: () => import('./shared/passkey/combined-ceremony').then((m) => m.CombinedCeremony),
  },
  {
    path: 'vault/passkeys/create',
    canActivate: [fullGuard],
    loadComponent: () => import('./shared/passkey/first-passkey/first-passkey').then((m) => m.FirstPasskey),
  },
  {
    path: 'passkey/sign-in',
    loadComponent: () => import('./shared/passkey/combined-ceremony').then((m) => m.CombinedCeremony),
  },
  {
    path: 'passkey/recovery',
    loadComponent: () => import('./shared/passkey/recovery/recovery-screen').then((m) => m.RecoveryScreen),
  },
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
    loadComponent: loadHomeLayout,
    children: [
      {
        path: 'home',
        data: { personalVault: true, requiresVault: true },
        loadComponent: loadHome,
      },
      {
        path: 'personal',
        data: { personalVault: true, offlinePersonal: true, backedSample: true, requiresVault: true },
        loadComponent: () => import('./finance/personal/personal').then((m) => m.PersonalFinance),
        loadChildren: () => import('./finance/personal/personal-routes').then((m) => m.personalRoutes),
      },
      {
        matcher: householdMatcher,
        data: { householdVault: true, backedSample: true, requiresVault: true },
        loadComponent: () => import('./household/household').then((m) => m.Household),
      },
      {
        path: 'menu',
        children: [
          { path: '', pathMatch: 'full', loadComponent: () => import('./menu/menu').then((m) => m.Menu) },
          {
            path: 'security',
            data: { personalVault: true, backedSample: true },
            loadComponent: () => import('./menu/security').then((m) => m.MenuSecurity),
          },
          {
            path: 'account',
            data: { menuSection: 'account' },
            loadComponent: () => import('./menu/menu').then((m) => m.Menu),
          },
          {
            path: 'preferences',
            data: { menuSection: 'preferences' },
            loadComponent: () => import('./menu/menu').then((m) => m.Menu),
          },
          {
            path: 'help',
            data: { menuSection: 'help' },
            loadComponent: () => import('./menu/menu').then((m) => m.Menu),
          },
        ],
      },
      // Both welcome routes can create a vault through guided setup.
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
