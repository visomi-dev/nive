import type { Routes } from '@angular/router';

import { topicMatcher } from './personal-route';

const offlinePersonal = { offlinePersonal: true };

export const personalRoutes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    data: offlinePersonal,
    loadComponent: () => import('./personal-index/personal-index').then((m) => m.PersonalIndex),
  },
  {
    matcher: topicMatcher('movements', [
      'detail',
      'edit',
      'add',
      'add/expense',
      'add/income',
      'add/transfer',
      'add/import',
    ]),
    data: offlinePersonal,
    loadComponent: () => import('./movements/movements').then((m) => m.Movements),
  },
  {
    path: 'charts',
    pathMatch: 'full',
    data: { ...offlinePersonal, charts: true },
    loadComponent: () => import('./personal-charts/personal-charts').then((m) => m.PersonalCharts),
  },
  {
    matcher: topicMatcher('accounts', ['add', 'add/savings', 'detail']),
    data: offlinePersonal,
    loadComponent: () => import('./accounts/accounts').then((m) => m.Accounts),
  },
  {
    matcher: topicMatcher('budget', ['add', 'detail', 'carryover', 'payments']),
    data: offlinePersonal,
    loadComponent: () => import('./budgets/budgets').then((m) => m.Budgets),
  },
  {
    matcher: topicMatcher('goals', ['add', 'detail']),
    data: offlinePersonal,
    loadComponent: () => import('./goals/goals').then((m) => m.Goals),
  },
  {
    matcher: topicMatcher('debts', ['add', 'detail']),
    data: { ...offlinePersonal, debts: true },
    loadComponent: () => import('./accounts/accounts').then((m) => m.Accounts),
  },
  {
    matcher: topicMatcher('merchants', ['add', 'detail', 'edit', 'unlinked']),
    data: offlinePersonal,
    loadComponent: () => import('../merchants/personal-merchants/personal-merchants').then((m) => m.PersonalMerchants),
  },
  {
    matcher: topicMatcher('shopping', ['add', 'detail']),
    data: offlinePersonal,
    loadComponent: () => import('./shopping/shopping').then((m) => m.Shopping),
  },
];
