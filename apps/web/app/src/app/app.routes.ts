import type { Routes } from '@angular/router';

import { anonymousGuard, enrollmentGuard, entryGuard, fullGuard, unverifiedGuard } from './auth/session/navigation';
import { welcomeGuard } from './onboarding/welcome-entry';

export const appRoutes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canActivate: [entryGuard],
    loadComponent: () => import('./not-found/not-found').then((m) => m.NotFound),
  },
  { path: 'foundations', loadComponent: () => import('./foundations/foundations').then((m) => m.Foundations) },
  {
    path: 'db-example/cloud/join',
    loadComponent: () => import('./db/example/cloud/join/cloud-join').then((m) => m.CloudJoin),
  },
  {
    path: 'auth',
    loadComponent: () => import('./auth/layouts/auth-layout/auth-layout').then((m) => m.AuthLayout),
    children: [
      {
        path: 'sign-in',
        pathMatch: 'full',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/passkeys/sign-in/sign-in').then((m) => m.SignIn),
      },
      {
        path: 'sign-up',
        pathMatch: 'full',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/passkeys/sign-up/sign-up').then((m) => m.SignUp),
      },
      {
        path: 'sign-in/password',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/password/credentials/credentials').then((m) => m.PasswordCredentials),
      },
      {
        path: 'sign-up/password',
        canActivate: [anonymousGuard],
        data: { signup: true },
        loadComponent: () => import('./auth/password/credentials/credentials').then((m) => m.PasswordCredentials),
      },
      {
        path: 'sign-in/verify',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/password/verify/verify').then((m) => m.PasswordVerify),
      },
      {
        path: 'verify-email',
        canActivate: [unverifiedGuard],
        loadComponent: () => import('./auth/email/verify/verify').then((m) => m.EmailVerify),
      },
      {
        path: 'forgot-password',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/password/reset-request/reset-request').then((m) => m.ResetRequest),
      },
      {
        path: 'reset-password',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/password/reset/reset').then((m) => m.PasswordReset),
      },
      {
        path: 'google/verify-email',
        loadComponent: () => import('./auth/google/verify/verify').then((m) => m.GoogleVerify),
      },
      {
        path: 'reauthenticate',
        canActivate: [fullGuard],
        loadComponent: () => import('./auth/session/reauthenticate/reauthenticate').then((m) => m.Reauthenticate),
      },
      {
        path: 'recovery',
        pathMatch: 'full',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/recovery/request/request').then((m) => m.RecoveryRequest),
      },
      {
        path: 'recovery/verify',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/recovery/verify/verify').then((m) => m.RecoveryVerify),
      },
      {
        path: 'recovery/enroll',
        canActivate: [enrollmentGuard],
        loadComponent: () => import('./auth/recovery/enroll/enroll').then((m) => m.Enroll),
      },
      {
        path: 'device-approval',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/devices/request/request').then((m) => m.DeviceApproval),
      },
    ],
  },
  {
    path: '',
    canActivate: [fullGuard],
    canActivateChild: [fullGuard],
    loadComponent: () =>
      import('./layouts/authenticated-layout/authenticated-layout').then((m) => m.AuthenticatedLayout),
    children: [
      {
        path: '',
        canMatch: [
          (_route, segments) => {
            if (segments.length !== 2) {
              return false;
            }

            const isVaultExample = segments[0].path === 'db-example' && segments[1].path === 'vault';

            return isVaultExample || (segments[0].path === 'vault' && segments[1].path === 'unlock');
          },
        ],
        loadChildren: () => import('./db/example/vault/vault-routes').then((m) => m.vaultRoutes),
      },
      {
        path: 'db-example/cloud',
        loadComponent: () => import('./db/example/cloud/cloud-example').then((m) => m.CloudExample),
      },
      {
        path: 'db-example/cloud/:tenantId/:scopeId',
        loadComponent: () => import('./db/example/cloud/cloud-example').then((m) => m.CloudExample),
      },
      { path: 'home', loadComponent: () => import('./home/home').then((m) => m.Home) },
      {
        path: 'personal',
        loadComponent: () => import('./finance/personal/personal').then((m) => m.PersonalFinance),
      },
      {
        path: 'welcome',
        canActivate: [welcomeGuard],
        loadComponent: () => import('./onboarding/welcome/welcome').then((m) => m.Welcome),
      },
      {
        path: 'db-example',
        loadComponent: () => import('./db/example/example').then((m) => m.DatabaseExampleRoute),
      },
      {
        path: 'db-example/:tenantId/:scopeId/:objectId',
        loadComponent: () => import('./db/example/example').then((m) => m.DatabaseExampleRoute),
      },
      { path: 'account', loadComponent: () => import('./auth/email/account/account').then((m) => m.Account) },
      {
        path: 'security',
        pathMatch: 'full',
        loadComponent: () => import('./auth/session/security/security').then((m) => m.Security),
      },
      {
        path: 'security/passkeys',
        loadComponent: () => import('./auth/passkeys/manage/manage').then((m) => m.ManagePasskeys),
      },
      {
        path: 'security/password',
        loadComponent: () => import('./auth/password/manage/manage').then((m) => m.ManagePassword),
      },
      {
        path: 'security/google',
        loadComponent: () => import('./auth/google/manage/manage').then((m) => m.ManageGoogle),
      },
      { path: 'security/totp', loadComponent: () => import('./auth/totp/manage/manage').then((m) => m.ManageTotp) },
      {
        path: 'security/recovery-codes',
        loadComponent: () => import('./auth/totp/backup-codes/backup-codes').then((m) => m.BackupCodes),
      },
      {
        path: 'security/sessions',
        loadComponent: () => import('./auth/session/sessions/sessions').then((m) => m.Sessions),
      },
      {
        path: 'security/devices/review',
        loadComponent: () => import('./auth/devices/review/review').then((m) => m.DeviceReview),
      },
    ],
  },
  { path: '**', loadComponent: () => import('./not-found/not-found').then((m) => m.NotFound) },
];
