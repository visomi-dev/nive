import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter, Router } from '@angular/router';
import { addAccount, emptyLedger, setBudget } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultWorkspace } from '../../db/vault-workspace';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { LocalImport } from '../../finance/personal/local-import/local-import';
import { LedgerDay } from '../../finance/personal/ledger-day';
import { WelcomeEntry } from '../welcome-entry';

import { defaultCheckpoint, readCheckpoint, writeCheckpoint, type WelcomeCheckpoint } from './welcome-checkpoint';
import { Welcome } from './welcome';

const account = 'synthetic-account';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

async function welcome(
  initialState = 'new',
  initialLedger: ReturnType<typeof emptyLedger> | null = null,
  method = 'passkey',
  hasHousehold = false,
) {
  const state = signal(initialState);
  const ledger = signal(initialLedger);
  const busy = signal(false);
  const recoveryWordsAvailable = signal<boolean | undefined>(undefined);
  const startPersonalSetup = vi.fn(async () => undefined);
  const refresh = vi.fn(async () => ledger());
  const refreshPersonal = vi.fn(async () => undefined);
  const workspace = {
    busy,
    recoveryWordsAvailable,
    pinDraft: signal(''),
    pinConfirmation: signal(''),
    target: () => null,
    canWriteObject: () => false,
    canInitialize: () => false,
    preparingVault: () => false,
    notice: () => '',
    pinSetupSelected: () => false,
    resumingPinSetup: () => false,
    startPersonalSetup,
    refreshPersonal,
    hasAccountPasskey: async () => false,
    vaultReady: () => false,
    showPin: () => false,
    showPrf: () => false,
    capabilities: { prf: () => 'unavailable' },
    privateResource: { recovery: { passphrase: () => '' } },
  };

  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  TestBed.overrideComponent(Welcome, {
    set: {
      providers: [
        {
          provide: Session,
          useValue: {
            full: () => true,
            snapshot: () => ({ method }),
            user: () => ({ id: account }),
            cancellation: () => new AbortController().signal,
          },
        },
        { provide: VaultWorkspace, useValue: workspace },
        { provide: LedgerStore, useValue: { ledger, refresh, ready: () => false } },
        { provide: LedgerDay, useValue: { today: () => '2026-12-14' } },
        {
          provide: WelcomeEntry,
          useValue: { state, detect: async () => undefined, hasHousehold: () => hasHousehold },
        },
      ],
    },
  });
  const fixture = TestBed.createComponent(Welcome);

  await fixture.whenStable();

  return {
    fixture,
    state,
    ledger,
    refresh,
    refreshPersonal,
    busy,
    recoveryWordsAvailable,
    startPersonalSetup,
    host: fixture.nativeElement as HTMLElement,
  };
}

it('reports a completed assistant check when nothing has arrived', async () => {
  writeCheckpoint(window, account, {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: 'agent-plan',
    method: 'agent',
    period: 'biweekly',
    vaultCreated: true,
  });

  const { fixture, host, refresh, refreshPersonal } = await welcome('empty', emptyLedger());

  [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Check progress')!.click();

  await fixture.whenStable();

  expect(refresh).toHaveBeenCalledOnce();
  expect(refreshPersonal).toHaveBeenCalledBefore(refresh);
  const checked = [...host.querySelectorAll('[role="status"]')].find((status) =>
    status.textContent.includes('Nothing has arrived from your assistant yet.'),
  );

  expect(checked?.textContent).toMatch(/Checked at \d/);

  [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Check progress')!.click();

  await fixture.whenStable();

  expect(checked?.textContent?.trim()).toBe('');
  expect(host.textContent).toContain('Nothing has arrived from your assistant yet.');
  expect(readCheckpoint(window, account)?.step).toBe('agent-plan');
});

it.each([false, true])(
  'leaves assistant setup for Home and clears only saved progress (data: %s)',
  async (withData) => {
    const checkpoint = {
      ...defaultCheckpoint(crypto.randomUUID()),
      step: 'agent-plan',
      method: 'agent',
      period: 'biweekly',
      vaultCreated: true,
    } as const;
    const ledger = withData
      ? addAccount(emptyLedger(), crypto.randomUUID(), {
          name: 'Synthetic checking',
          currency: 'MXN',
          openingMinor: '0',
        })
      : emptyLedger();

    writeCheckpoint(window, account, checkpoint);

    const { fixture, host, state } = await welcome('empty', ledger);

    state.set(withData ? 'existing' : 'empty');

    await fixture.whenStable();

    const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    const actions = host.querySelector('.ui-stacked-actions')!;
    const last = actions.lastElementChild as HTMLButtonElement;

    expect(last.textContent.trim()).toBe(withData ? 'Leave it for later' : 'Go to Home');
    last.click();

    await fixture.whenStable();

    expect(navigate.mock.calls[0][0].toString()).toBe('/home');
    expect(readCheckpoint(window, account)).toEqual(withData ? null : checkpoint);
  },
);

it.each([
  { step: 'agent-plan', short: true, state: 'existing' },
  { step: 'agent-plan', short: undefined, state: 'existing' },
  { step: 'plan', short: true, state: 'existing' },
  { step: 'agent-plan', short: true, state: 'empty' },
] as const)('opens Home instead of an old $step step (short: $short, Personal: $state)', async (saved) => {
  writeCheckpoint(window, account, {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: saved.step,
    short: saved.short,
    method: saved.step === 'plan' ? 'web' : 'agent',
    vaultCreated: true,
  });

  const navigate = vi.spyOn(Router.prototype, 'navigateByUrl').mockResolvedValue(true);

  try {
    await welcome(saved.state, emptyLedger(), 'passkey', saved.state === 'empty');

    expect(navigate.mock.calls[0][0].toString()).toBe('/home');
    expect(readCheckpoint(window, account)).toBeNull();
  } finally {
    navigate.mockRestore();
  }
});

it.each([
  { data: 'only an RFC', accounts: false, hasHousehold: false, home: false },
  { data: 'an account', accounts: true, hasHousehold: false, home: true },
  { data: 'an RFC and a Household', accounts: false, hasHousehold: true, home: true },
])('returns to an unfinished import only before there is data: $data', async ({ accounts, hasHousehold, home }) => {
  const ledger = accounts
    ? addAccount(emptyLedger(), crypto.randomUUID(), {
        name: 'Synthetic checking',
        currency: 'MXN',
        openingMinor: '0',
      })
    : { ...emptyLedger(), ownerRfc: 'ZZZ010101Z90' };

  writeCheckpoint(window, account, {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: 'import',
    method: 'import',
    vaultCreated: true,
  });

  const navigate = vi.spyOn(Router.prototype, 'navigateByUrl').mockResolvedValue(true);

  try {
    await welcome('existing', ledger, 'passkey', hasHousehold);

    expect(navigate.mock.calls.map(([url]) => url.toString())).toEqual(home ? ['/home'] : []);
  } finally {
    navigate.mockRestore();
  }
});

it('keeps the connection error and recognizes a different budget cadence on a later check', async () => {
  const id = crypto.randomUUID();
  const ledger = addAccount(emptyLedger(), id, { name: 'Synthetic checking', currency: 'MXN', openingMinor: '0' });

  writeCheckpoint(window, account, {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: 'agent-plan',
    method: 'agent',
    period: 'biweekly',
    vaultCreated: true,
  });

  const { fixture, host, refresh, state } = await welcome('empty', ledger);

  state.set('existing');

  await fixture.whenStable();

  const navigate = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
  const check = [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Check progress')!;

  refresh.mockRejectedValueOnce(new Error('synthetic connection error'));
  check.click();

  await fixture.whenStable();

  expect(host.textContent).toContain('Couldn’t check setup. Check your connection and try again.');
  expect(navigate).not.toHaveBeenCalled();

  refresh.mockResolvedValueOnce(
    setBudget(ledger, { accountId: id, month: '2026-12', category: 'Groceries', limitMinor: '10000', basisMonths: [] }),
  );

  check.click();

  await fixture.whenStable();

  expect(navigate.mock.calls[0][0].toString()).toBe('/home');
  expect(readCheckpoint(window, account)).toBeNull();
});

function savedBudget(step: WelcomeCheckpoint['step']) {
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), step, method: 'import' as const, vaultCreated: true };
  const ledger = {
    ...emptyLedger(),
    history: [{ requestId: draft.saveId, digest: '1'.repeat(64), results: [{ accountId: crypto.randomUUID() }] }],
  };

  writeCheckpoint(window, account, draft);

  return { draft, ledger };
}

it.each([
  ['/personal?setup=web#personal-budgets', '/personal?setup=web#personal-budgets', 'Open personal finances'],
  ['https://example.test/personal', '/home', 'Go to Home'],
])('finishes with the allowlisted destination for %s', async (returnTo, destination, label) => {
  const { draft, ledger } = savedBudget('done');

  writeCheckpoint(window, account, { ...draft, returnTo, household: 'later' });

  const { fixture, host } = await welcome('existing', ledger);
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
  const finish = [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === label);

  finish!.click();

  await fixture.whenStable();

  expect(navigate.mock.calls[0][0].toString()).toBe(destination);
  expect(readCheckpoint(window, account)).toBeNull();
});

it('resumes a saved checkpoint with its spending, cadence and amount choices', async () => {
  writeCheckpoint(window, account, defaultCheckpoint(crypto.randomUUID()));

  const { fixture, host } = await welcome();
  const choice = () => host.querySelector<HTMLInputElement>('input:checked')?.value;
  const next = async () => {
    host.querySelector<HTMLButtonElement>('button[type=submit]')!.click();

    await fixture.whenStable();
  };

  expect(host.querySelector('legend')?.textContent).toBe('What do you want to tackle first?');
  expect(host.querySelectorAll('svg[aria-hidden=true]')).toHaveLength(3);
  expect(host.textContent).not.toContain('Share household expenses');
  expect(choice()).toBe('spend');

  await next();

  expect(choice()).toBe('monthly');

  await next();

  expect(choice()).toBe('web');

  await next();

  expect(choice()).toBe('12000');
  expect(host.textContent).toContain('Main account (MXN, starts at zero) · My spending');
});

it('keeps Continue focusable and marks it unavailable while the vault is busy', async () => {
  writeCheckpoint(window, account, defaultCheckpoint(crypto.randomUUID()));

  const { fixture, host, busy } = await welcome();
  const next = host.querySelector<HTMLButtonElement>('button[type=submit]')!;

  next.focus();
  busy.set(true);

  await fixture.whenStable();

  next.click();

  expect(readCheckpoint(window, account)?.step).toBe('goal');
  expect(document.activeElement).toBe(next);
  expect(next.disabled).toBe(false);
  expect(next.getAttribute('aria-disabled')).toBe('true');

  busy.set(false);

  await fixture.whenStable();

  next.click();

  await fixture.whenStable();

  expect(readCheckpoint(window, account)?.step).toBe('period');
});

it('resumes a saved choice and hides the decision cards while the vault is locked', async () => {
  writeCheckpoint(window, account, { ...defaultCheckpoint(crypto.randomUUID()), step: 'method', method: 'import' });

  const { fixture, host, state } = await welcome();

  expect(host.querySelector('legend')?.textContent).toBe('How do you want to start?');
  expect(host.querySelector<HTMLInputElement>('input:checked')?.value).toBe('import');

  state.set('locked');

  await fixture.whenStable();

  expect(host.querySelector('h1')?.textContent).toContain('Unlock your vault');
  expect(host.querySelector('fieldset')).toBeNull();
});

it('offers retry and Home if vault setup cannot be verified', async () => {
  const { fixture, host, state } = await welcome();

  state.set('unavailable');

  await fixture.whenStable();

  expect(host.querySelector('[role="status"]')?.textContent).toContain('Your data is unavailable right now.');
  expect(host.querySelector('button')?.textContent?.trim()).toBe('Try again');
  expect(host.querySelector('a[href="/home"]')?.textContent?.trim()).toBe('Go to Home');
  expect(host.querySelector('fieldset')).toBeNull();
});

it('opens Import in a created vault and skips to the plain goal step', async () => {
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), step: 'create' as const, method: 'import' as const };

  writeCheckpoint(window, account, draft);

  const { fixture, host } = await welcome('empty', emptyLedger());

  expect(host.querySelector('h1')?.textContent).toContain('Import movements');
  expect(host.textContent).toContain('Step 6 of 8');
  expect(host.querySelector('app-local-import input[type=file]')).not.toBeNull();
  expect(host.querySelector('app-local-import details')).toBeNull();
  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'import', vaultCreated: true });
  const importer = fixture.debugElement.query(By.directive(LocalImport)).injector.get(LocalImport);

  expect(importer.request()).toBe(draft.importId);

  const skip = [...host.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Skip import for now',
  );

  skip!.click();

  await fixture.whenStable();

  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'budget', vaultCreated: true });
  expect(host.querySelector('h1')?.textContent).toContain('How much do you want to spend each month?');
  expect(host.textContent).toContain('Step 7 of 8');
  expect(host.querySelector('app-local-import')).toBeNull();
  expect(host.textContent).not.toContain('movements imported');
});

it('resumes the agent prompt and completes after an arbitrary budget appears in the synced ledger', async () => {
  const draft = {
    ...defaultCheckpoint(crypto.randomUUID()),
    step: 'agent-plan' as const,
    method: 'agent' as const,
    vaultCreated: true,
  };
  const accountId = crypto.randomUUID();
  const initial = addAccount(emptyLedger(), accountId, {
    name: 'Synthetic checking',
    currency: 'MXN',
    openingMinor: '42500',
  });

  writeCheckpoint(window, account, draft);

  const { fixture, host, ledger, state } = await welcome('empty', initial);

  state.set('existing');

  await fixture.whenStable();

  expect(host.querySelector('h1')?.textContent).toContain('Your data is here');
  expect(host.querySelector('a[href="/personal/budget?schedule=monthly"]')?.textContent).toContain('Set your plan');
  expect(host.textContent).toContain('Step 7 of 8');
  expect(host.textContent).toContain('a budget from my statements');
  expect(host.querySelector('fieldset')).toBeNull();
  expect(readCheckpoint(window, account)).toEqual(draft);

  ledger.set(
    setBudget(initial, { accountId, category: 'Groceries', month: '2027-01', limitMinor: '743250', basisMonths: [] }),
  );

  await fixture.whenStable();

  expect(host.querySelector('h1')?.textContent).toContain('Do you organize expenses with family?');
  expect(host.textContent).toContain('Step 8 of 8');
  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'household-question' });
});

it.each(['importId', 'saveId'] as const)('resumes Import and recovers an approved receipt under %s', async (key) => {
  const initial = savedBudget('import');
  const { fixture, host, ledger } = await welcome('existing', initial.ledger);

  expect(host.querySelector<HTMLInputElement>('input[type=file]')?.value).toBe('');
  expect(host.textContent).toContain('Local file');
  expect(host.querySelector('app-import-review')).toBeNull();

  ledger.set({
    ...initial.ledger,
    imports: [
      {
        id: initial.draft[key],
        digest: '4'.repeat(64),
        rowOutcomes: [
          {
            sourceIdentity: { kind: 'file', digest: '2'.repeat(64), position: { row: 2 } },
            outcome: 'post',
            movementId: crypto.randomUUID(),
          },
        ],
      },
    ],
  });

  await fixture.whenStable();

  expect(readCheckpoint(window, account)).toEqual({ ...initial.draft, step: 'household-question' });
  expect(host.querySelector('h1')?.textContent).toContain('Do you organize expenses with family?');
});

it('discards the in-tab savings amount when the method changes after Back', async () => {
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), goal: 'saving' as const, step: 'savings-amount' as const };

  writeCheckpoint(window, account, draft);

  const { fixture, host } = await welcome();
  const amount = () => host.querySelector<HTMLInputElement>('#welcome-savings-target')!;
  const clickButton = async (text: string) => {
    [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)!.click();

    await fixture.whenStable();
  };
  const choose = async (value: string) => {
    host.querySelector<HTMLInputElement>(`input[value="${value}"]`)!.click();

    await fixture.whenStable();
  };

  amount().value = '4321.23';
  amount().dispatchEvent(new Event('input'));

  await clickButton('Continue');

  expect(host.textContent).toContain('Step 5 of 8');

  await clickButton('Back');

  expect(amount().value).toBe('4321.23');

  await clickButton('Back');

  await choose('import');

  await choose('web');

  await clickButton('Continue');

  expect(amount().value).toBe('6000.00');
  expect(readCheckpoint(window, account)?.saveId).not.toBe(draft.saveId);
});

it('continues to import when a checkpoint has saved its goal during vault creation', async () => {
  const { draft, ledger } = savedBudget('create');
  const { host } = await welcome('existing', ledger);

  expect(host.querySelector('h1')?.textContent).toContain('Import movements');
  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'import' });
});

it('persists a biweekly choice and shows the matching budget labels after resuming', async () => {
  writeCheckpoint(window, account, defaultCheckpoint(crypto.randomUUID()));

  const { fixture, host } = await welcome();
  const next = async () => {
    host.querySelector<HTMLButtonElement>('button[type=submit]')!.click();

    await fixture.whenStable();
  };

  await next();

  expect(host.querySelector('legend')?.textContent).toBe('How often do you get paid?');

  host.querySelector<HTMLInputElement>('input[value=biweekly]')!.click();

  await next();

  await next();

  expect(readCheckpoint(window, account)).toMatchObject({ period: 'biweekly', step: 'budget' });
  expect(host.querySelector('h1')?.textContent).toContain('How much do you want to spend each half-month?');
  expect(host.textContent).toContain('Per half-month');
  expect(host.textContent).toContain('This half-month only');
});

it('shows the PIN step without reserving a workspace or saving a checkpoint on entry', async () => {
  const { host, startPersonalSetup } = await welcome('new', null, 'password');

  expect(host.querySelector('h1')?.textContent).toContain('Create a PIN');
  expect(startPersonalSetup).not.toHaveBeenCalled();
  expect(readCheckpoint(window, account)).toBeNull();
});

it('shows the plan recovery warning only for an unbacked vault', async () => {
  const { fixture, host, recoveryWordsAvailable } = await welcome('empty', emptyLedger());
  const warning = 'If you lose this device before saving your 12 words, you lose your plan.';

  expect(host.textContent).not.toContain(warning);

  recoveryWordsAvailable.set(false);

  await fixture.whenStable();

  expect(host.textContent).toContain(warning);

  recoveryWordsAvailable.set(true);

  await fixture.whenStable();

  expect(host.textContent).not.toContain(warning);
});

it.each(['short', 'long', 'failure'] as const)(
  'keeps the first plan available through a %s setup check',
  async (outcome) => {
    const { fixture, host, state } = await welcome();

    document.documentElement.style.setProperty('--ui-loading-delay-ms', '2200');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

    try {
      state.set('checking');
      fixture.detectChanges();
      expect(host.querySelector('h1')?.textContent).toContain('Let’s make your first plan');
      expect(host.querySelector('app-loading-skeleton [aria-busy="true"]')).toBeTruthy();
      vi.advanceTimersByTime(outcome === 'long' ? 2199 : 100);
      fixture.detectChanges();
      expect(host.querySelector('[data-loading-skeleton]')).toBeNull();

      if (outcome === 'long') {
        vi.advanceTimersByTime(1);
        fixture.detectChanges();
        expect(host.querySelector('[data-loading-skeleton]')).toBeTruthy();
      }

      state.set(outcome === 'failure' ? 'unavailable' : 'new');
      fixture.detectChanges();

      expect(host.querySelector('app-loading-skeleton')).toBeNull();

      if (outcome === 'failure') {
        expect(host.querySelector('[role="status"]')?.textContent).toContain('Your data is unavailable right now.');
        expect(host.querySelector('button')?.textContent?.trim()).toBe('Try again');
      } else {
        expect(host.querySelector('fieldset')).toBeTruthy();
      }
    } finally {
      vi.useRealTimers();
      document.documentElement.style.removeProperty('--ui-loading-delay-ms');
    }
  },
);
