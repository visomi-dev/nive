import { type Routes } from '@angular/router';
import { NotFound } from '@nive/web-angular/not-found/not-found';
import { adminGuard, entryGuard, fullGuard } from '@nive/web-angular/auth/session/navigation';

export const appRoutes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canActivate: [entryGuard],
    component: NotFound,
  },
  {
    path: 'admin/observability',
    pathMatch: 'full',
    canMatch: [adminGuard],
    canActivate: [fullGuard],
    loadComponent: () => import('./observability/dashboard/dashboard').then((m) => m.ObservabilityDashboard),
  },
  { path: 'admin/observability', pathMatch: 'full', component: NotFound },
  {
    path: '',
    canActivateChild: [fullGuard],
    loadComponent: () =>
      import('./layouts/authenticated-layout/authenticated-layout').then((m) => m.AuthenticatedLayout),
    children: [
      { path: 'account', loadComponent: () => import('./auth/email/account/account').then((m) => m.Account) },
      {
        path: 'security',
        pathMatch: 'full',
        loadComponent: () => import('./auth/session/security/security').then((m) => m.Security),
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
  { path: 'security/passkeys', pathMatch: 'full', redirectTo: 'vault/passkeys' },
  { path: '', loadChildren: () => import('@nive/web-auth/app').then((m) => m.authRoutes) },
  { path: '', loadChildren: () => import('@nive/web-vault/app').then((m) => m.vaultRoutes) },
  { path: '**', component: NotFound },
];
