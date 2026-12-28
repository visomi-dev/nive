import { type Routes } from '@angular/router';
import { NotFound } from '@nive/web-angular/not-found/not-found';
import {
  anonymousGuard,
  enrollmentGuard,
  fullGuard,
  vaultSignInRedirect,
  unverifiedGuard,
} from '@nive/web-angular/auth/session/navigation';

export const appRoutes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'auth/sign-in' },
  {
    path: 'auth',
    loadComponent: () => import('./auth/layouts/auth-layout/auth-layout').then((m) => m.AuthLayout),
    children: [
      {
        path: 'sign-in',
        pathMatch: 'full',
        canActivate: [anonymousGuard, vaultSignInRedirect],
        loadComponent: () => import('./auth/passkeys/sign-in/sign-in').then((m) => m.SignIn),
      },
      {
        path: 'sign-in/other',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/passkeys/sign-in/sign-in').then((m) => m.SignIn),
      },
      {
        path: 'sign-up',
        pathMatch: 'full',
        canActivate: [anonymousGuard, vaultSignInRedirect],
        loadComponent: () => import('./auth/passkeys/sign-up/sign-up').then((m) => m.SignUp),
      },
      {
        path: 'sign-up/other',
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
        data: { sessionBound: true },
        loadComponent: () => import('./auth/email/verify/verify').then((m) => m.EmailVerify),
      },
      {
        path: 'forgot-password',
        canActivate: [anonymousGuard],
        data: { allowFull: true },
        loadComponent: () => import('./auth/password/reset-request/reset-request').then((m) => m.ResetRequest),
      },
      {
        path: 'reset-password',
        canActivate: [anonymousGuard],
        data: { allowFull: true },
        loadComponent: () => import('./auth/password/reset/reset').then((m) => m.PasswordReset),
      },
      {
        path: 'google/confirm',
        loadComponent: () => import('./auth/google/confirm/confirm').then((m) => m.GoogleConfirm),
      },
      {
        path: 'google/verify-email',
        loadComponent: () => import('./auth/google/verify/verify').then((m) => m.GoogleVerify),
      },
      {
        path: 'google/link',
        canActivate: [fullGuard],
        data: { sessionBound: true },
        loadComponent: () => import('./auth/google/link/link').then((m) => m.ManageGoogle),
      },
      {
        path: 'reauthenticate',
        canActivate: [fullGuard],
        data: { sessionBound: true },
        loadComponent: () => import('./auth/session/reauthenticate/reauthenticate').then((m) => m.Reauthenticate),
      },
      {
        path: 'recovery',
        pathMatch: 'full',
        canActivate: [anonymousGuard],
        data: { allowFull: true },
        loadComponent: () => import('./auth/recovery/request/request').then((m) => m.RecoveryRequest),
      },
      {
        path: 'recovery/verify',
        canActivate: [anonymousGuard],
        data: { allowFull: true },
        loadComponent: () => import('./auth/recovery/verify/verify').then((m) => m.RecoveryVerify),
      },
      {
        path: 'recovery/enroll',
        canActivate: [enrollmentGuard],
        data: { sessionBound: true },
        loadComponent: () => import('./auth/recovery/enroll/enroll').then((m) => m.Enroll),
      },
      {
        path: 'device-approval',
        canActivate: [anonymousGuard],
        loadComponent: () => import('./auth/devices/request/request').then((m) => m.DeviceApproval),
      },
    ],
  },
  { path: '**', component: NotFound },
];
