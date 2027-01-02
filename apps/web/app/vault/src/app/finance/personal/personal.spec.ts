import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { filter, firstValueFrom } from 'rxjs';
import {
  addSavingsGoal,
  budgetPeriodContaining,
  emptyLedger,
  ledgerMovementCapacity,
  LedgerMovementLimit,
  postMovement,
  setBudget,
  type Ledger,
} from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';
import { VaultError } from '@visomi-stack/shared-db';

import { VaultWorkspace } from '../../db/vault-workspace';
import { PaymentReminders } from '../../notifications/payment-reminders';
import { PushPreferences } from '../../notifications/push-preferences';
import { vaultMessage } from '../../shared/vault/vault-messages';

import { PersonalActivityState } from './activity/personal-activity-state';
import { LedgerChanges, ledgerChangeError } from './ledger-changes';
import { LedgerStore } from './ledger-store';
import { localDate } from './ledger-view';
import { PersonalFinance } from './personal';
import { personalRoutes } from './personal-routes';

const closePreferences = () => undefined;
const openPreferences = () => closePreferences;

async function personal(
  ledger: Ledger = emptyLedger(),
  url = '/personal',
  initiallyReady = true,
  detect = vi.fn(),
  enrolled = true,
) {
  const ready = signal(initiallyReady);
  const workspace = {
    canWriteObject: () => false,
    waitingForLimit: signal(false),
    bindingLoaded: () => true,
    enrolled: () => enrolled,
    vaultReady: ready,
    target: () => null,
    canPair: () => false,
    notice: () => vaultMessage('locked'),
    privateResource: {
      conflict: () => false,
      pending: () => false,
      membership: () => null,
      recovery: { passphrase: () => '' },
    },
  };

  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ path: 'personal', component: PersonalFinance, children: personalRoutes }]),
      { provide: Session, useValue: { cancellation: signal(new AbortController().signal) } },
      { provide: PaymentReminders, useValue: { noticeVersion: signal(0) } },
      {
        provide: PushPreferences,
        useValue: { open: openPreferences, paymentReminders: signal(false), statusKnown: signal(false) },
      },
    ],
  });

  TestBed.overrideComponent(PersonalFinance, {
    set: {
      providers: [
        LedgerChanges,
        {
          provide: PersonalActivityState,
          useValue: { visible: () => false, canRead: () => false, discover: vi.fn(() => vi.fn()) },
        },
        { provide: VaultWorkspace, useValue: workspace },
        {
          provide: LedgerStore,
          useValue: {
            ready,
            upgradeRequired: () => false,
            detect,
            ledger: () => (ready() ? ledger : null),
          },
        },
      ],
    },
  });

  const harness = await RouterTestingHarness.create(url);

  await harness.fixture.whenStable();

  return {
    fixture: harness.fixture,
    host: harness.routeNativeElement!,
    component: harness.routeDebugElement!.componentInstance as PersonalFinance,
    ready,
    workspace,
  };
}

it.each([
  [39_999, null],
  [40_000, { remaining: 10_000, nearLimit: false }],
  [47_499, { remaining: 2501, nearLimit: false }],
  [47_500, { remaining: 2500, nearLimit: true }],
  [50_000, { remaining: 0, nearLimit: true }],
])('calculates the Personal capacity status for %i stored transactions', (count, status) => {
  expect(ledgerMovementCapacity(count)).toEqual(status);
});

it('explains why adding a transaction failed at capacity', () => {
  expect(ledgerChangeError(new LedgerMovementLimit())).toBe(
    'We couldn’t add the transaction because you’ve reached your limit. You can still edit existing transactions.',
  );
});

it('opens the index with the month control and shortcuts including Merchants', async () => {
  const { fixture, host, ready } = await personal(emptyLedger(), '/personal', false);
  const shortcuts = () => [...host.querySelectorAll('app-personal-index app-more-options a')];

  expect(shortcuts()).toHaveLength(0);
  expect(host.querySelector('#personal-pin, button')).toBeNull();

  ready.set(true);

  await fixture.whenStable();

  expect(shortcuts().map((shortcut) => shortcut.getAttribute('href'))).toEqual(
    ['budget', 'goals', 'debts', 'charts', 'shopping', 'merchants'].map((topic) => `/personal/${topic}`),
  );

  expect(shortcuts().map((shortcut) => shortcut.textContent?.trim())).toEqual([
    'Budget',
    'Goals',
    'Debts',
    'Charts',
    'Shopping',
    'Merchants',
  ]);

  expect(host.querySelector('#personal-overview-months-toggle')).not.toBeNull();
  expect(host.querySelector('#personal-pin, a[href="/personal/movements/add"]')).toBeNull();
});

it('offers a vault check after a warm return that could not load a ledger', async () => {
  let finish!: (error: Error) => void;
  const checking = new Promise<void>((_, reject) => {
    finish = reject;
  });
  const detect = vi.fn().mockReturnValue(checking);
  const { fixture, host, component, ready, workspace } = await personal(
    emptyLedger(),
    '/personal',
    false,
    detect,
    false,
  );

  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('Loading page…');

  workspace.waitingForLimit.set(true);
  fixture.detectChanges();

  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('Syncing will continue in a moment.');

  workspace.waitingForLimit.set(false);

  ready.set(true);

  await fixture.whenStable();

  expect(host.querySelector('h1')?.textContent?.trim()).toBe('Personal');
  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('Loading page…');

  ready.set(false);

  const complete = TestBed.runInInjectionContext(() =>
    firstValueFrom(toObservable(component.returnPending).pipe(filter((pending) => !pending))),
  );

  finish(new VaultError('stale-operation'));

  await complete;

  await fixture.whenStable();

  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.querySelector('button')?.textContent?.trim()).toBe('Check vault again');
});

it.each([
  ['movements', 'Movements', '/personal/movements/add', 'Add movement'],
  ['accounts', 'Accounts', '/personal/accounts/add', 'Add account'],
  ['budget', 'Budget', '/personal/accounts/add', 'Add account'],
  ['goals', 'Goals', '/personal/goals/add', 'Add goal'],
  ['debts', 'Debts', '/personal/debts/add', 'Add debt'],
  ['shopping', 'Shopping', '/personal/accounts/add', 'Add account'],
])('gives the empty %s screen a next step', async (topic, title, href, action) => {
  const { host } = await personal(emptyLedger(), `/personal/${topic}`);

  expect(host.querySelector('h1')?.textContent?.trim()).toBe(title);
  expect(host.querySelector(`a[appUI="button"][href="${href}"]`)?.textContent?.trim()).toBe(action);
  expect(host.textContent).not.toContain('$0');
});

it('shows account balances and recent movements and keeps the budget and account screens', async () => {
  const id = '10000000-0000-4000-8000-000000000001';
  const today = localDate();
  const initial: Ledger = {
    ...emptyLedger(),
    accounts: [
      { id, name: 'Synthetic cash', currency: 'MXN', openingMinor: '435500' },
      { id: '10000000-0000-4000-8000-000000000003', name: 'Synthetic savings', currency: 'MXN', openingMinor: '0' },
    ],
  };
  const spent = postMovement(
    initial,
    '10000000-0000-4000-8000-000000000002',
    { kind: 'expense', accountId: id, date: today, amountMinor: '500', note: 'Synthetic books' },
    'Books',
  );
  const ledger = setBudget(spent, {
    accountId: id,
    month: today.slice(0, 7),
    category: 'Books',
    limitMinor: '200',
    basisMonths: [],
  });
  const { fixture, host } = await personal(ledger);

  const balances = host.querySelector('app-personal-index dl')!;
  const recent = host.querySelector('app-personal-index section[aria-labelledby="personal-recent-heading"]')!;

  expect(balances.textContent).toContain('You have');
  expect(balances.textContent).toContain('$4,350');
  expect(balances.textContent).not.toContain('4,350.00');
  expect(recent.querySelectorAll('a[app-movement-row]')).toHaveLength(1);
  expect(recent.querySelector('a[app-movement-row]')?.textContent).toContain('Synthetic books');
  expect(recent.querySelector('a[href="/personal/movements"]')?.textContent?.trim()).toBe('View all');

  host.querySelector<HTMLAnchorElement>('a[href="/personal/budget"]')?.click();

  await fixture.whenStable();

  expect(host.querySelector('app-personal-budgets')?.textContent).toMatch(/Over by\s+\$3/);

  const category = host.querySelector('a[href^="/personal/budget/detail"]')!;

  expect(category.textContent).toMatch(/\$5 of\s+\$2/);
  expect(category.textContent).toMatch(/Over by\s+\$3/);
  expect(category.textContent).not.toContain('Synthetic cash');
  expect(category.textContent).not.toContain('Synthetic savings');

  host.querySelector<HTMLAnchorElement>('app-personal-budgets a[href="/personal"]')?.click();

  await fixture.whenStable();

  host.querySelector<HTMLAnchorElement>('a[href="/personal/accounts"]')?.click();

  await fixture.whenStable();

  expect(host.querySelector('#personal-accounts')?.textContent).toContain('Accounts');
  expect(host.querySelector(`a[id="${id}"]`)?.textContent).toContain('Synthetic cash');
  expect(host.querySelector(`a[id="${id}"]`)?.getAttribute('href')).toBe(`/personal/accounts/detail#${id}`);
});

it('shows zero saved when a goal exists', async () => {
  const accountId = '10000000-0000-4000-8000-000000000001';
  const goalId = '10000000-0000-4000-8000-000000000002';
  const date = localDate();
  const ledger = addSavingsGoal(
    {
      ...emptyLedger(),
      accounts: [{ id: accountId, name: 'Savings', currency: 'MXN', openingMinor: '0', profile: { kind: 'savings' } }],
    },
    goalId,
    { name: 'Trip', accountId, currency: 'MXN', startDate: date, targetDate: date, targetMinor: '10000' },
  );
  const { fixture, host } = await personal(ledger);

  host.querySelector<HTMLAnchorElement>('a[href="/personal/goals"]')?.click();

  await fixture.whenStable();

  const goal = host.querySelector<HTMLAnchorElement>('a[href^="/personal/goals/detail"]');

  expect(goal?.querySelector('.tabular-nums')?.textContent?.trim()).toBe('$0');
  expect(goal?.textContent).toContain('Trip');
  expect(goal?.textContent).not.toContain('Add goal');
});

it('names an amount owed and shows it subtracted from the active account total', async () => {
  const { host } = await personal(
    {
      ...emptyLedger(),
      accounts: [
        {
          id: '10000000-0000-4000-8000-000000000001',
          name: 'Synthetic cash',
          currency: 'MXN',
          openingMinor: '800000',
        },
        {
          id: '10000000-0000-4000-8000-000000000002',
          name: 'Synthetic card',
          currency: 'MXN',
          openingMinor: '-630000',
          profile: {
            kind: 'debt',
            subtype: 'credit_card',
            annualRateBps: 900,
            paymentDay: 1,
            statementCutDay: 20,
            minimumPaymentMinor: '1000',
          },
        },
      ],
    },
    '/personal/accounts',
  );

  expect(host.querySelector('app-personal-accounts')?.textContent).toContain('$1,700');
  expect(host.querySelector('app-personal-accounts')?.textContent).toContain('Active accounts, minus what you owe.');
  expect(host.querySelector('a[href*="000000000002"]')?.textContent).toMatch(/You owe\s+\$6,300/);
});

it('shows one connection error when vault discovery cannot reach the server', async () => {
  const detect = vi.fn().mockRejectedValueOnce(new HttpErrorResponse({ status: 0 }));
  const { host } = await personal(emptyLedger(), '/personal', false, detect);

  const alerts = [...host.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent?.trim());

  expect(detect).toHaveBeenCalledOnce();
  expect(alerts).toEqual(["Couldn't connect. Try again when the connection is back."]);
});

it('shows the saved half-month budget when the vault opens', async () => {
  const accountId = 'c4ddc0eb-097c-428d-b480-9a3bbf945718';
  const { start } = budgetPeriodContaining('biweekly', localDate());
  const { host } = await personal(
    {
      ...emptyLedger(),
      accounts: [{ id: accountId, name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }],
      budgets: [
        {
          accountId,
          category: 'Books',
          periodKind: 'biweekly',
          periodStart: start,
          limitMinor: '3000',
          basisMonths: [],
        },
      ],
    },
    '/personal/budget',
  );

  expect(host.querySelector<HTMLSelectElement>('#budget-kind')?.value).toBe('biweekly');
  expect(host.querySelector('[aria-label="Budget lines"] a')?.textContent).toContain('Books');
});

it.each(['movements', 'accounts', 'budget', 'goals', 'debts', 'shopping'])(
  'leaves unlock to the frame on /personal/%s',
  async (topic) => {
    const { fixture, host, component, ready, workspace } = await personal(emptyLedger(), `/personal/${topic}`, false);

    expect(component.returnVault()).toBe(workspace);
    expect(component.returnPending()).toBe(false);
    expect(host.querySelector('app-workspace-back-link, [app-workspace-back-link]')).toBeNull();
    expect(host.querySelector('button, #personal-pin')).toBeNull();

    ready.set(true);
    component.focusAfterVaultReturn();

    await fixture.whenStable();

    const heading = host.querySelector('h1');

    expect(heading).not.toBeNull();
    expect(document.activeElement).toBe(heading);
  },
);
