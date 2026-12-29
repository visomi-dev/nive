import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import {
  budgetPeriodContaining,
  changePlanDigest,
  type ChangePlan,
  emptyLedger,
  localCalendarDate,
  type Ledger,
} from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

import type { VaultResource } from '../db/vault-resource';
import { VaultWorkspace } from '../db/vault-workspace';
import { LedgerStore } from '../finance/personal/ledger-store';
import { WelcomeEntry } from '../onboarding/welcome-entry';
import { defaultCheckpoint, type WelcomeCheckpoint, writeCheckpoint } from '../onboarding/welcome/welcome-checkpoint';
import { saveWelcomePlan } from '../onboarding/welcome/welcome-save';
import { pendingCombinedCredential, retainCombinedPrf } from '../shared/passkey/combined-prf';
import { vaultMessage } from '../shared/vault/vault-messages';

import { Home } from './home';
import { HomeOpening } from './opening/home-opening';

function setup(reminder: ReturnType<VaultResource['recoveryReminder']> = null) {
  const target = signal<object | null>(null);
  const loaded = signal(false);
  const detectPersonal = vi.fn().mockResolvedValue(undefined);
  const ready = signal(false);
  const pendingPersonalSetup = signal(false);
  const canInitialize = signal(false);
  const synchronized = signal(false);
  const ledger = signal<Ledger | null>(null);
  const notice = signal('');
  const skipAutomaticPasskey = signal(false);

  const owner = crypto.randomUUID();

  TestBed.configureTestingModule({
    providers: [provideRouter([]), { provide: Session, useValue: { user: () => ({ id: owner }) } }],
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
              pending: () => false,
              conflict: () => null,
              recovery: { passphrase: () => '' },
            },
          },
        },
        { provide: LedgerStore, useValue: { ledger, upgradeRequired: () => false } },
        WelcomeEntry,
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
    host,
    ledger,
    loaded,
    navigate,
    notice,
    owner,
    pendingPersonalSetup,
    ready,
    skipAutomaticPasskey,
    synchronized,
    target,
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

  expect(host.querySelector('a[href="/personal"]')?.textContent?.trim()).toBe('Set up spending');
  expect(host.querySelectorAll('a')).toHaveLength(1);
  expect(detectPersonal).toHaveBeenCalledWith(true);
});

it.each<{
  state: 'new' | 'pending-setup' | 'initializing' | 'locked' | 'empty' | 'existing';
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
  {
    state: 'existing',
    step: 'budget',
    prompt: 'You still need to make your plan.',
    path: '/welcome',
    detail: 'It takes a minute: tell us how much you can spend.',
  },
  { state: 'empty', step: 'savings-amount', prompt: 'You still need to make your plan.', path: '/welcome' },
  { state: 'existing', step: 'import', prompt: 'Pick up where you left off.', path: '/welcome' },
  { state: 'existing', step: 'household-question', prompt: 'Pick up where you left off.', path: '/welcome' },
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

    const vaultReady = state === 'empty' || state === 'existing';

    loaded.set(true);
    target.set(['new', 'pending-setup'].includes(state) ? null : {});
    pendingPersonalSetup.set(state === 'pending-setup');
    canInitialize.set(state === 'initializing');
    ready.set(vaultReady);
    synchronized.set(vaultReady);

    if (vaultReady) {
      ledger.set({
        ...emptyLedger(),
        accounts:
          state === 'existing'
            ? [{ id: crypto.randomUUID(), name: 'Checking', currency: 'MXN', openingMinor: '0', archived: false }]
            : [],
      });
    }

    if (step) {
      writeCheckpoint(window, owner, {
        ...defaultCheckpoint(crypto.randomUUID()),
        step,
        ...(step === 'import' && { method: 'import' }),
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
    } finally {
      writeCheckpoint(window, owner, null);
    }
  },
);

it('uses the signup receipt for the Home balance even when a weekly budget also exists', async () => {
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

  expect(host.querySelector('.home-balance')?.textContent?.replaceAll(/\s+/g, ' ').trim()).toBe('Left to spend $6,000');
  expect(host.querySelector('.home-field .home-prompt')).toBeNull();
  expect(host.querySelector('.home-attention p')?.textContent?.trim()).toBe('Pick up where you left off.');
  expect(host.querySelector('.home-attention a[href="/welcome"]')?.textContent?.trim()).toBe('Continue setup');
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
  const setupLink = host.querySelector('.home-body a[href="/personal"]');
  const message = vaultMessage('operation_expired');

  expect(action?.textContent?.trim()).toBe('View my words');
  expect(setupLink?.textContent?.trim()).toBe('Set up spending');

  notice.set(message);

  await fixture.whenStable();

  expect(fixture.componentInstance.syncNotice()).toBe(message);
  expect(recoveryAction()).toBe(action);
  expect(host.querySelector('.home-body a[href="/personal"]')).toBe(setupLink);

  notice.set('');

  await fixture.whenStable();

  expect(fixture.componentInstance.syncNotice()).toBe('');
  expect(recoveryAction()).toBe(action);
  expect(host.querySelector('.home-body a[href="/personal"]')).toBe(setupLink);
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
