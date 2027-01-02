/* eslint-disable max-lines -- Home state and dashboard regressions share the same component fixture. */
import { LOCALE_ID, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import {
  addAccount,
  budgetPeriodContaining,
  changePlanDigest,
  type ChangePlan,
  emptyLedger,
  localCalendarDate,
  type Ledger,
  postMovement,
  setBudget,
} from '@nive/finance';
import { createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { Session } from '@nive/web-angular/auth/session/session';

import type { VaultResource } from '../db/vault-resource';
import { VaultWorkspace } from '../db/vault-workspace';
import { LedgerStore } from '../finance/personal/ledger-store';
import { WelcomeEntry } from '../onboarding/welcome-entry';
import {
  defaultCheckpoint,
  readCheckpoint,
  type WelcomeCheckpoint,
  writeCheckpoint,
} from '../onboarding/welcome/welcome-checkpoint';
import { saveWelcomePlan } from '../onboarding/welcome/welcome-save';
import { pendingCombinedCredential, retainCombinedPrf } from '../shared/passkey/combined-prf';
import { vaultStorageKey } from '../shared/storage/local-data';
import { vaultMessage } from '../shared/vault/vault-messages';
import { HouseholdStore } from '../household/household-store';

import { Home } from './home';
import { HomeSpending } from './home-spending/home-spending';
import { HomeOpening } from './opening/home-opening';

function setup(reminder: ReturnType<VaultResource['recoveryReminder']> = null, locale = 'en-US') {
  const target = signal<object | null>(null);
  const loaded = signal(false);
  const detectPersonal = vi.fn().mockResolvedValue(undefined);
  const ready = signal(false);
  const pendingPersonalSetup = signal(false);
  const canInitialize = signal(false);
  const synchronized = signal(false);
  const pending = signal(false);
  const upgradeRequired = signal(false);
  const hasDiscoveredHousehold = signal(false);
  const ledger = signal<Ledger | null>(null);
  const householdLedger = signal<HouseholdLedger | null>(null);
  const notice = signal('');
  const skipAutomaticPasskey = signal(false);

  const owner = crypto.randomUUID();

  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      { provide: LOCALE_ID, useValue: locale },
      { provide: Session, useValue: { user: () => ({ id: owner }) } },
    ],
  });

  TestBed.overrideComponent(Home, {
    set: {
      providers: [
        {
          provide: VaultWorkspace,
          useValue: {
            target,
            bindingLoaded: loaded,
            hasBinding: loaded,
            detectPersonal,
            objectBackups: () => true,
            canInitialize,
            pendingPersonalSetup,
            hasDiscoveredHousehold,
            vaultReady: ready,
            canUnlockPasskey: loaded,
            missingPasskey: () => false,
            busy: () => false,
            skipAutomaticPasskey,
            notice,
            privateResource: {
              synchronized,
              membership: () => null,
              recoveryReminder: () => reminder,
              checkRecoveryReminder: async () => undefined,
              pending,
              conflict: () => null,
              recovery: { passphrase: () => '' },
            },
          },
        },
        { provide: LedgerStore, useValue: { ledger, upgradeRequired } },
        WelcomeEntry,
      ],
    },
  });

  TestBed.overrideComponent(HomeSpending, {
    set: {
      providers: [
        {
          provide: VaultWorkspace,
          useValue: {
            busy: () => false,
            bindingLoaded: () => false,
            vaultReady: () => false,
            detectHousehold: async () => undefined,
          },
        },
        { provide: HouseholdStore, useValue: { ledger: householdLedger } },
      ],
    },
  });
  const fixture = TestBed.createComponent(Home);
  const host = fixture.nativeElement as HTMLElement;
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);

  return {
    canInitialize,
    detectPersonal,
    fixture,
    hasDiscoveredHousehold,
    householdLedger,
    host,
    ledger,
    loaded,
    navigate,
    notice,
    owner,
    pending,
    pendingPersonalSetup,
    ready,
    skipAutomaticPasskey,
    synchronized,
    target,
    upgradeRequired,
  };
}

function primaryActions(host: HTMLElement) {
  return [...host.querySelectorAll('a.bg-blue-600, button.bg-blue-600')].filter(
    (action) => !action.closest('[hidden]'),
  );
}

it('ends the opening at locked Home while retaining the Household passkey result', async () => {
  const { fixture, loaded, owner, skipAutomaticPasskey, target } = setup();
  const opening = TestBed.inject(HomeOpening);
  const session = new AbortController();
  const household = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(6), 'HKDF', false, ['deriveKey']);
  const discard = vi.fn();

  retainCombinedPrf(
    window,
    owner,
    'AQ',
    {
      keys: { household },
      expiresAt: Date.now() + 60_000,
      personalUnavailable: true,
      householdUnavailable: false,
      discard,
    },
    session.signal,
  );

  try {
    loaded.set(true);
    target.set({});
    skipAutomaticPasskey.set(true);
    const router = TestBed.inject(Router);

    opening.begin({
      links: {
        other: router.parseUrl('/other'),
        signup: router.parseUrl('/signup'),
        recovery: router.parseUrl('/recovery'),
      },
    });

    await fixture.whenStable();

    expect(fixture.componentInstance.returnPending()).toBe(false);
    expect(opening.pending()).toBe(false);
    expect(pendingCombinedCredential(window, owner, 'household')).toBe('AQ');
    expect(discard).not.toHaveBeenCalled();
  } finally {
    session.abort();
  }
});

it('opens Welcome for a verified empty ledger without a checkpoint', async () => {
  const { fixture, host, ledger, loaded, navigate, ready, synchronized, target } = setup();

  target.set({});
  ready.set(true);
  synchronized.set(true);
  ledger.set(emptyLedger());

  await fixture.whenStable();

  expect(navigate).not.toHaveBeenCalled();

  loaded.set(true);

  await fixture.whenStable();

  expect(navigate).toHaveBeenCalledExactlyOnceWith('/welcome', { replaceUrl: true });
  expect(host.querySelector('a[href="/welcome"]')).toBeNull();
});

it('waits for discovery and offers only the highest priority setup action', async () => {
  const { detectPersonal, fixture, host, ledger, loaded, navigate, owner, ready, synchronized, target } = setup();
  const checkpoint = defaultCheckpoint(crypto.randomUUID());

  writeCheckpoint(window, owner, checkpoint);

  fixture.detectChanges();

  expect(fixture.componentInstance.returnPending()).toBe(true);

  await vi.waitFor(() => expect(fixture.componentInstance.returnPending()).toBe(false));

  await fixture.whenStable();

  expect(host.querySelector('a[href="/welcome"]')).toBeNull();
  expect(host.querySelector('button')?.textContent?.trim()).toBe('Try loading again');

  loaded.set(true);

  await fixture.whenStable();

  expect(host.querySelector('a[href="/welcome"]')?.textContent?.trim()).toBe('Continue setup');
  expect(host.querySelectorAll('a[href="/welcome"]')).toHaveLength(2);
  expect(navigate).not.toHaveBeenCalled();

  writeCheckpoint(window, owner, null);
  target.set({});

  await fixture.whenStable();

  expect(host.querySelector('a[href="/vault"]')?.textContent?.trim()).toBe('Unlock');

  ready.set(true);
  synchronized.set(true);
  ledger.set({
    ...emptyLedger(),
    accounts: [
      {
        id: 'bcb10aae-e392-4f8b-a994-739ec61bfb14',
        name: 'Synthetic checking',
        currency: 'MXN',
        openingMinor: '0',
        archived: false,
      },
    ],
  });

  await fixture.whenStable();

  expect(host.querySelector('a[href="/personal/budget"]')?.textContent?.trim()).toBe('Set your plan');
  expect(detectPersonal).toHaveBeenCalledWith(true);
});

it.each<{
  state: 'new' | 'pending-setup' | 'initializing' | 'locked' | 'empty';
  step?: WelcomeCheckpoint['step'];
  detail?: string;
  prompt: string;
  path: string;
}>([
  { state: 'new', step: 'goal', prompt: 'Finish setting up Nive to see how much you have left.', path: '/welcome' },
  { state: 'pending-setup', prompt: 'You still need to finish protecting your data.', path: '/vault' },
  { state: 'initializing', step: 'create', prompt: 'You still need to finish protecting your data.', path: '/welcome' },
  { state: 'locked', prompt: 'Unlock Nive to see your money.', path: '/vault' },
  { state: 'locked', step: 'create', prompt: 'Unlock Nive to see your money.', path: '/welcome' },
  {
    state: 'empty',
    step: 'budget',
    prompt: 'You still need to make your plan.',
    path: '/welcome',
    detail: 'It takes a minute: tell us how much you can spend.',
  },
  { state: 'empty', step: 'savings-amount', prompt: 'You still need to make your plan.', path: '/welcome' },
])(
  'renders the setup message and responsive actions for $state with checkpoint $step',
  async ({ state, step, prompt, path, detail }) => {
    const {
      canInitialize,
      fixture,
      host,
      ledger,
      loaded,
      navigate,
      owner,
      pendingPersonalSetup,
      ready,
      synchronized,
      target,
    } = setup({ due: true, hasExpense: false, replace: false });

    const vaultReady = state === 'empty';

    loaded.set(true);
    target.set(['new', 'pending-setup'].includes(state) ? null : {});
    pendingPersonalSetup.set(state === 'pending-setup');
    canInitialize.set(state === 'initializing');
    ready.set(vaultReady);
    synchronized.set(vaultReady);

    if (vaultReady) {
      ledger.set(emptyLedger());
    }

    if (step) {
      writeCheckpoint(window, owner, {
        ...defaultCheckpoint(crypto.randomUUID()),
        step,
        ...(step === 'savings-amount' && { goal: 'saving' }),
        vaultCreated: vaultReady,
      });
    }

    try {
      await fixture.whenStable();

      expect(host.querySelector('.home-field .home-prompt')!.textContent.trim()).toBe(prompt);
      expect(host.querySelector('.home-setup-copy p:nth-child(2)')?.textContent?.trim()).toBe(detail);
      expect(host.querySelector('.home-field app-welcome-art[aria-hidden="true"]')).not.toBeNull();

      const desktopAction = host.querySelector('.home-field a.home-setup-primary');
      const mobileAction = host.querySelector('.home-body a.home-setup-below');

      for (const action of [desktopAction, mobileAction]) {
        expect(action!.getAttribute('href')).toBe(path);
        expect(action!.textContent.trim()).toBe(state === 'locked' ? 'Unlock' : 'Continue setup');
      }

      expect(primaryActions(host)).toEqual([desktopAction, mobileAction]);
      expect(navigate).not.toHaveBeenCalled();
      expect(readCheckpoint(window, owner)?.step).toBe(step);
    } finally {
      writeCheckpoint(window, owner, null);
    }
  },
);

it.each(['checking', 'unavailable', 'corrupt', 'pending-sync', 'upgrade-required'] as const)(
  'leaves the checkpoint intact while Personal is %s',
  async (state) => {
    const { fixture, host, ledger, loaded, navigate, owner, pending, ready, synchronized, target, upgradeRequired } =
      setup();
    const checkpoint = { ...defaultCheckpoint(crypto.randomUUID()), vaultCreated: true };

    loaded.set(true);
    target.set({});
    ready.set(true);
    synchronized.set(state === 'corrupt');
    pending.set(state === 'pending-sync');
    upgradeRequired.set(state === 'upgrade-required');
    ledger.set(state === 'checking' ? emptyLedger() : null);
    writeCheckpoint(window, owner, checkpoint);

    try {
      await fixture.whenStable();

      expect(fixture.debugElement.injector.get(WelcomeEntry).state()).toBe(state);
      expect(readCheckpoint(window, owner)).toEqual(checkpoint);
      expect(host.querySelector('a[href="/welcome"]')).toBeNull();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      writeCheckpoint(window, owner, null);
    }
  },
);

it.each([
  ['budget', 'expense'],
  ['import', 'income'],
  ['household-question', undefined],
] as const)('clears a stale %s checkpoint and shows Home for data without a plan (%s)', async (step, kind) => {
  const { fixture, host, ledger, loaded, navigate, owner, ready, synchronized, target } = setup();
  const other = crypto.randomUUID();
  const checkpoint = {
    ...defaultCheckpoint(crypto.randomUUID()),
    step,
    method: step === 'import' ? ('import' as const) : ('web' as const),
    vaultCreated: true,
  };
  const accountId = crypto.randomUUID();
  const accounts = [{ id: accountId, name: 'Checking', currency: 'MXN' as const, openingMinor: '0', archived: false }];
  const withAccount = { ...emptyLedger(), accounts };
  const today = localCalendarDate(new Date());
  const removeItem = vi.spyOn(Storage.prototype, 'removeItem');

  loaded.set(true);
  target.set({});
  ready.set(true);
  synchronized.set(true);
  ledger.set(emptyLedger());
  writeCheckpoint(window, owner, checkpoint);
  writeCheckpoint(window, other, checkpoint);

  try {
    await fixture.whenStable();

    expect(host.querySelector('a[href="/welcome"]')).not.toBeNull();
    expect(readCheckpoint(window, owner)).toEqual(checkpoint);

    ledger.set(
      kind
        ? postMovement(withAccount, crypto.randomUUID(), {
            kind,
            accountId,
            date: today,
            amountMinor: '8500',
            note: 'Synthetic movement',
          })
        : withAccount,
    );

    await fixture.whenStable();

    expect(host.querySelector('a[href="/welcome"]')).toBeNull();
    expect(host.querySelector('.home-prompt')?.textContent?.trim()).toBe('Set a plan to see how much you have left.');
    expect(primaryActions(host).map((action) => action.textContent?.trim())).toEqual(['Set your plan']);
    expect(host.querySelector('.home-add-secondary')?.textContent?.trim()).toBe('Add expense');
    expect(host.querySelector('.home-add-secondary')?.getAttribute('href')).toBe('/personal/movements/add/expense');
    expect(host.querySelector('.home-recent')?.textContent).toContain(
      kind === 'expense' ? 'Synthetic movement' : 'No expenses yet.',
    );

    expect(readCheckpoint(window, owner)).toBeNull();
    expect(readCheckpoint(window, other)).toEqual(checkpoint);
    expect(removeItem.mock.calls.filter(([key]) => key === vaultStorageKey(`nive:welcome:${owner}`))).toHaveLength(1);
    expect(navigate).not.toHaveBeenCalled();
  } finally {
    removeItem.mockRestore();
    writeCheckpoint(window, owner, null);
    writeCheckpoint(window, other, null);
  }
});

it.each(['missing', 'personal', 'household', 'done'] as const)(
  'stays on Home with a Household and empty Personal (checkpoint: %s)',
  async (kind) => {
    const { fixture, hasDiscoveredHousehold, host, ledger, loaded, navigate, owner, ready, synchronized, target } =
      setup();
    const steps = { missing: 'goal', personal: 'goal', household: 'household-invite', done: 'done' } as const;
    const checkpoint: WelcomeCheckpoint = {
      ...defaultCheckpoint(crypto.randomUUID()),
      step: steps[kind],
      vaultCreated: true,
      ...(['household', 'done'].includes(kind) && { entry: 'household', household: 'yes' }),
    };

    hasDiscoveredHousehold.set(true);
    loaded.set(true);
    target.set({});
    ready.set(true);
    synchronized.set(true);
    ledger.set(emptyLedger());

    if (kind !== 'missing') {
      writeCheckpoint(window, owner, checkpoint);
    }

    try {
      await fixture.whenStable();

      expect(host.querySelector('a[href="/welcome"]')).toBeNull();

      const open = host.querySelector('app-home-spending a[href="/household"]');

      expect(open?.querySelector('span:not(.sr-only)')?.textContent?.trim()).toBe('Open');
      expect(open?.querySelector('.sr-only')?.textContent?.trim()).toBe('Household');
      expect(readCheckpoint(window, owner)).toEqual(kind === 'household' ? checkpoint : null);
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      writeCheckpoint(window, owner, null);
    }
  },
);

it.each(['debt', 'saving'] as const)('links to the existing %s plan when there is no budget', async (kind) => {
  const { fixture, host, ledger, loaded, ready, synchronized, target } = setup();
  const today = localCalendarDate(new Date());
  const id = crypto.randomUUID();
  const debt = {
    kind: 'debt',
    subtype: 'credit_card',
    annualRateBps: 1200,
    minimumPaymentMinor: '10000',
    paymentDay: 20,
    statementCutDay: 10,
  } as const;
  const account: Ledger['accounts'][number] = {
    id,
    name: 'Synthetic account',
    currency: 'MXN',
    openingMinor: '0',
    archived: false,
    profile: kind === 'debt' ? debt : { kind: 'savings' },
  };

  loaded.set(true);
  ready.set(true);
  synchronized.set(true);
  target.set({});
  ledger.set({
    ...emptyLedger(),
    accounts: [account],
    ...(kind === 'debt'
      ? {
          debtPlans: [
            {
              currency: 'MXN',
              startMonth: today.slice(0, 7),
              strategy: 'avalanche',
              monthlyCapMinor: '12000',
              debts: [{ accountId: id, accountName: account.name, owedMinor: '250000', profile: debt }],
            },
          ],
        }
      : {
          goals: [
            {
              id,
              accountId: id,
              name: 'Synthetic goal',
              currency: 'MXN',
              targetMinor: '45000',
              startDate: today,
              targetDate: '2028-01-01',
            },
          ],
        }),
  });

  await fixture.whenStable();

  expect(host.querySelector('.home-balance')).toBeNull();
  expect(host.querySelector('a[href="/personal/budget"]')).toBeNull();
  expect(
    host.querySelector(kind === 'debt' ? 'a[href="/personal/debts"]' : 'a[href="/personal/goals"]'),
  ).not.toBeNull();

  expect(host.querySelector('a[href="/personal/movements/add/expense"]')).not.toBeNull();
});

it('clears the optional checkpoint and includes weekly spending alongside the signup budget', async () => {
  const { fixture, host, ledger, loaded, owner, ready, synchronized, target } = setup();
  const id = crypto.randomUUID();
  const other = crypto.randomUUID();
  const today = localCalendarDate(new Date());

  loaded.set(true);
  ready.set(true);
  synchronized.set(true);
  target.set({});
  ledger.set({
    ...emptyLedger(),
    accounts: [
      { id, name: 'Signup account', currency: 'MXN', openingMinor: '0', archived: false },
      { id: other, name: 'Other account', currency: 'MXN', openingMinor: '0', archived: false },
    ],
    budgets: [
      {
        accountId: other,
        category: 'Groceries',
        periodKind: 'weekly',
        periodStart: budgetPeriodContaining('weekly', today).start,
        limitMinor: '20000',
        basisMonths: [],
      },
      {
        accountId: id,
        category: 'My spending',
        periodKind: 'biweekly',
        periodStart: budgetPeriodContaining('biweekly', today).start,
        limitMinor: '600000',
        basisMonths: [],
      },
    ],
    history: [{ requestId: id, digest: 'synthetic', results: [{ accountId: id }, { accountId: id }] }],
  });

  writeCheckpoint(window, owner, {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: 'household-question',
    vaultCreated: true,
  });

  await fixture.whenStable();

  expect(host.querySelector('.home-balance')?.textContent?.replaceAll(/\s+/g, ' ').trim()).toBe('Left to spend $6,200');
  expect(host.querySelector('.home-count')?.textContent?.trim()).toBe('Across 2 budgets');
  expect(host.querySelector('.home-field .home-prompt')).toBeNull();
  expect(host.querySelector('.home-attention a[href="/welcome"]')).toBeNull();
  expect(readCheckpoint(window, owner)).toBeNull();
  expect(host.querySelector('.home-body button.bg-blue-600')?.textContent?.trim()).toBe('Add expense');
  expect(primaryActions(host)).toHaveLength(1);
  writeCheckpoint(window, owner, null);
});

it('keeps the same recovery button in the attention area when a notice clears', async () => {
  const { fixture, host, ledger, loaded, notice, ready, synchronized, target } = setup({
    due: false,
    hasExpense: false,
    replace: false,
  });

  loaded.set(true);
  ready.set(true);
  synchronized.set(true);
  target.set({});
  ledger.set({
    ...emptyLedger(),
    accounts: [
      { id: crypto.randomUUID(), name: 'Synthetic checking', currency: 'MXN', openingMinor: '0', archived: false },
    ],
  });

  await vi.waitFor(() => expect(fixture.componentInstance.returnPending()).toBe(false));

  await fixture.whenStable();

  const recoveryAction = () => host.querySelector('.home-attention > app-recovery-reminder:not([hidden]) button');
  const action = recoveryAction();
  const setupLink = host.querySelector('.home-body a[href="/personal/budget"]');
  const message = vaultMessage('operation_expired');

  expect(action?.textContent?.trim()).toBe('View my words');
  expect(setupLink?.textContent?.trim()).toBe('Set your plan');

  notice.set(message);

  await fixture.whenStable();

  expect(fixture.componentInstance.syncNotice()).toBe(message);
  expect(recoveryAction()).toBe(action);
  expect(host.querySelector('.home-body a[href="/personal/budget"]')).toBe(setupLink);

  notice.set('');

  await fixture.whenStable();

  expect(fixture.componentInstance.syncNotice()).toBe('');
  expect(recoveryAction()).toBe(action);
  expect(host.querySelector('.home-body a[href="/personal/budget"]')).toBe(setupLink);
});

it('only accepts the original expense when retrying a committed request ID', async () => {
  const requestId = crypto.randomUUID();
  const today = localCalendarDate(new Date());
  const expense = {
    kind: 'add_transaction',
    movementId: requestId,
    movement: { kind: 'expense', accountId: crypto.randomUUID(), date: today, amountMinor: '8500', note: 'Original' },
  } satisfies ChangePlan['operations'][number];
  const operations = [expense];
  const digest = await changePlanDigest({ requestId, operations });
  const ledger = { ...emptyLedger(), history: [{ requestId, digest, results: [{ movementId: requestId }] }] };
  const update = vi.fn();
  const store = {
    guardReady: vi.fn().mockReturnValue(() => true),
    runtimeSnapshot: async () => ({ ledger, revision: 1 }),
    update,
  } as unknown as LedgerStore;
  const options = { authorize: () => true, compareReceipt: true };

  await expect(saveWelcomePlan(store, requestId, today, () => operations, options)).resolves.toBeUndefined();

  const changed = { ...expense, movement: { ...expense.movement, amountMinor: '10000' } };

  await expect(saveWelcomePlan(store, requestId, today, () => [changed], options)).rejects.toThrow('request_conflict');

  expect(update).not.toHaveBeenCalled();
});

it('uses the same currency context for the plan, spending figures, and accessible table', async () => {
  const { fixture, hasDiscoveredHousehold, householdLedger, host, ledger, loaded, ready, synchronized, target } = setup(
    null,
    'es',
  );
  const today = localCalendarDate();
  const accountId = crypto.randomUUID();
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const personal = addAccount(emptyLedger(), accountId, { name: 'Travel', currency: 'USD', openingMinor: '0' });
  const budget = setBudget(personal, {
    accountId,
    month: today.slice(0, 7),
    category: 'Books',
    limitMinor: '50000',
    basisMonths: [],
  });

  loaded.set(true);
  target.set({});
  ready.set(true);
  synchronized.set(true);
  ledger.set(
    postMovement(
      budget,
      crypto.randomUUID(),
      {
        kind: 'expense',
        accountId,
        date: today,
        amountMinor: '15300',
        note: 'Synthetic books',
      },
      'Books',
    ),
  );

  const text = (selector: string) => host.querySelector(selector)?.textContent?.trim().replaceAll('\u00a0', ' ');

  await fixture.whenStable();

  expect(text('.home-balance strong')).toBe('$347');
  expect(text('.spending-amount')).toBe('$153');
  expect(text('app-home-spending table tbody tr:last-child td')).toBe('$153');

  hasDiscoveredHousehold.set(true);
  householdLedger.set({
    ...createHouseholdLedger('MXN', owner),
    expenses: [
      {
        id: crypto.randomUUID(),
        payerId: owner.id,
        date: today,
        description: 'Synthetic expense',
        amountMinor: '78900',
      },
    ],
  });

  await fixture.whenStable();

  expect(text('.home-balance strong')).toBe('USD 347');
  expect(text('.spending-amount')).toBe('USD 153');
  expect(text('app-home-spending table tbody tr:last-child td')).toBe('USD 153');
  expect(host.querySelector('.figures')?.textContent).toContain('$789');
});

it('prefers an active peso account for the main chart and keeps archived currencies in the amounts', async () => {
  const { fixture, host, ledger, loaded, ready, synchronized, target } = setup(null, 'es');
  const today = localCalendarDate();
  const pesoId = crypto.randomUUID();
  const dollarId = crypto.randomUUID();
  const usd = addAccount(emptyLedger(), dollarId, { name: 'Travel', currency: 'USD', openingMinor: '0' });
  const mixed = addAccount(usd, pesoId, { name: 'Pesos', currency: 'MXN', openingMinor: '0' });
  const spent = postMovement(mixed, crypto.randomUUID(), {
    kind: 'expense',
    accountId: dollarId,
    date: today,
    amountMinor: '153600',
    note: '',
  });

  loaded.set(true);
  ready.set(true);
  synchronized.set(true);
  target.set({});
  ledger.set(
    postMovement(spent, crypto.randomUUID(), {
      kind: 'expense',
      accountId: pesoId,
      date: today,
      amountMinor: '2500',
      note: '',
    }),
  );

  const mainTotal = () =>
    host.querySelector('app-home-spending table tbody tr:last-child td')?.textContent?.trim().replaceAll('\u00a0', ' ');

  await fixture.whenStable();

  expect(mainTotal()).toBe('$25');

  ledger.update((current) => ({
    ...current!,
    accounts: current!.accounts.map((account) => (account.id === pesoId ? { ...account, archived: true } : account)),
  }));

  await fixture.whenStable();

  expect(mainTotal()).toBe('USD 1,536');
});

it('defaults the main chart to pesos when Personal has no accounts', async () => {
  const { fixture, hasDiscoveredHousehold, householdLedger, host, ledger, loaded, ready, synchronized, target } = setup(
    null,
    'es',
  );

  loaded.set(true);
  ready.set(true);
  synchronized.set(true);
  target.set({});
  hasDiscoveredHousehold.set(true);
  ledger.set(emptyLedger());
  householdLedger.set(createHouseholdLedger('EUR', { id: crypto.randomUUID(), name: 'Synthetic owner' }));

  await fixture.whenStable();

  expect(host.querySelector('app-home-spending table tbody tr:last-child td')?.textContent?.trim()).toBe('$0');
  expect(host.querySelector('app-home-spending table thead tr')?.children).toHaveLength(2);
});
