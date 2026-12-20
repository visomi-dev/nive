import { DOCUMENT } from '@angular/common';
import { inject } from '@angular/core';
import { type Routes } from '@angular/router';
import { webSurface } from '@nive/web-angular/shared/web-surface';
import { NotFound } from '@nive/web-angular/not-found/not-found';
import {
  adminGuard,
  anonymousGuard,
  enrollmentGuard,
  entryGuard,
  fullGuard,
  unverifiedGuard,
} from '@nive/web-angular/auth/session/navigation';

export const appRoutes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canActivate: [entryGuard],
    data: { landing: '/account' },
    component: NotFound,
  },
  {
    path: 'auth',
    canMatch: [() => webSurface(inject(DOCUMENT)) !== 'app'],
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
        path: 'google/link',
        canActivate: [fullGuard],
        loadComponent: () => import('./auth/google/manage/manage').then((m) => m.ManageGoogle),
      },
      {
        path: 'passkeys/enroll',
        canActivate: [fullGuard],
        loadComponent: () => import('./auth/passkeys/enroll/enroll-passkey').then((m) => m.EnrollPasskey),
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
    canActivateChild: [fullGuard],
    loadComponent: () =>
      import('./layouts/authenticated-layout/authenticated-layout').then((m) => m.AuthenticatedLayout),
    children: [
      {
        path: 'admin/observability',
        canMatch: [adminGuard],
        loadComponent: () => import('./observability/dashboard/dashboard').then((m) => m.ObservabilityDashboard),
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
  { path: '**', component: NotFound },
];
