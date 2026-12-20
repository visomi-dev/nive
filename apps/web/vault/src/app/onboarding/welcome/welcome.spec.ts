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

async function welcome(initialState = 'new', initialLedger: ReturnType<typeof emptyLedger> | null = null) {
  const state = signal(initialState);
  const ledger = signal(initialLedger);
  const workspace = {
    busy: () => false,
    pinDraft: signal(''),
    pinConfirmation: signal(''),
    target: () => null,
    canWriteObject: () => false,
    canInitialize: () => false,
    showPin: () => false,
    showPrf: () => false,
    capabilities: { prf: () => 'unavailable' },
    privateResource: { recovery: { recoveryDownload: () => '' } },
  };

  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  TestBed.overrideComponent(Welcome, {
    set: {
      providers: [
        { provide: Session, useValue: { full: () => true, user: () => ({ id: account }) } },
        { provide: VaultWorkspace, useValue: workspace },
        { provide: LedgerStore, useValue: { ledger } },
        { provide: LedgerDay, useValue: { today: () => '2026-12-14' } },
        { provide: WelcomeEntry, useValue: { state, detect: async () => undefined } },
      ],
    },
  });
  const fixture = TestBed.createComponent(Welcome);

  await fixture.whenStable();

  return { fixture, state, ledger, host: fixture.nativeElement as HTMLElement };
}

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
  ['/household', '/household', 'Open Household'],
  ['/personal?setup=web#personal-budgets', '/personal?setup=web#personal-budgets', 'Open personal finances'],
  ['https://example.test/personal', '/home', 'Go to Home'],
])('finishes with the allowlisted destination for %s', async (returnTo, destination, label) => {
  const { draft, ledger } = savedBudget('done');

  writeCheckpoint(window, account, { ...draft, returnTo });

  const { fixture, host } = await welcome('existing', ledger);
  const router = TestBed.inject(Router);
  const navigate = vi.spyOn(router, 'navigateByUrl').mockResolvedValue(true);
  const finish = [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === label);

  finish!.click();

  await fixture.whenStable();

  expect(navigate.mock.calls[0][0].toString()).toBe(destination);
  expect(readCheckpoint(window, account)).toBeNull();
});

it('preselects the spending, web and MXN 12,000 choices and discloses the scope', async () => {
  const { fixture, host } = await welcome();
  const choice = () => host.querySelector<HTMLInputElement>('input:checked')?.value;
  const next = async () => {
    host.querySelector<HTMLButtonElement>('button[type=submit]')!.click();

    await fixture.whenStable();
  };

  expect(host.querySelector('legend')?.textContent).toBe('What do you want to achieve?');
  expect(host.querySelectorAll('svg[aria-hidden=true]')).toHaveLength(4);
  expect(host.textContent).toContain('Share household expenses');
  expect(choice()).toBe('spend');

  await next();

  expect(choice()).toBe('web');

  await next();

  expect(choice()).toBe('12000');
  expect(host.textContent).toContain('Main account (MXN, starts at zero) · Monthly spending');
});

it('resumes a saved choice and hides the decision cards while the vault is locked', async () => {
  writeCheckpoint(window, account, { ...defaultCheckpoint(crypto.randomUUID()), step: 'method', method: 'import' });

  const { fixture, host, state } = await welcome();

  expect(host.querySelector('legend')?.textContent).toBe('How do you want to start?');
  expect(host.querySelector<HTMLInputElement>('input:checked')?.value).toBe('import');

  state.set('locked');

  await fixture.whenStable();

  expect(host.querySelector('h1')?.textContent).toContain('Open your vault');
  expect(host.querySelector('fieldset')).toBeNull();
});

it('offers retry and Home if vault setup cannot be verified', async () => {
  const { fixture, host, state } = await welcome();

  state.set('unavailable');

  await fixture.whenStable();

  expect(host.querySelector('[role="status"]')?.textContent).toContain('Your vault is unavailable right now.');
  expect(host.querySelector('button')?.textContent?.trim()).toBe('Try again');
  expect(host.querySelector('a[href="/home"]')?.textContent?.trim()).toBe('Go to Home');
  expect(host.querySelector('fieldset')).toBeNull();
});

it('opens Import in a created vault and skips to the plain goal step', async () => {
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), step: 'create' as const, method: 'import' as const };

  writeCheckpoint(window, account, draft);

  const { fixture, host } = await welcome('empty', emptyLedger());

  expect(host.querySelector('h1')?.textContent).toContain('Import movements');
  expect(host.textContent).toContain('Step 4 of 5');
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
  expect(host.querySelector('h1')?.textContent).toContain('What’s your budget?');
  expect(host.textContent).toContain('Step 5 of 5');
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

  const { fixture, host, ledger } = await welcome('existing', initial);

  expect(host.querySelector('h1')?.textContent).toContain('Your agent builds your plan');
  expect(host.textContent).toContain('Step 5 of 5');
  expect(host.textContent).toContain('next month’s budget');
  expect(host.querySelector('fieldset')).toBeNull();
  expect(readCheckpoint(window, account)).toEqual(draft);

  ledger.set(
    setBudget(initial, { accountId, category: 'Groceries', month: '2027-01', limitMinor: '743250', basisMonths: [] }),
  );

  await fixture.whenStable();

  expect(host.querySelector('h1')?.textContent).toContain('Your budget is ready');
  expect(host.textContent).not.toContain('Step 5 of 5');
  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'done' });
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

  expect(readCheckpoint(window, account)).toEqual({ ...initial.draft, step: 'done' });
  expect(host.querySelector('h1')?.textContent).toContain('Your budget is ready');
  expect(host.textContent).toContain('1 movement imported');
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

  expect(host.textContent).toContain('Step 4 of 5');

  await clickButton('Back');

  expect(amount().value).toBe('4321.23');

  await clickButton('Back');

  await choose('import');

  await choose('web');

  await clickButton('Continue');

  expect(amount().value).toBe('6000.00');
  expect(readCheckpoint(window, account)?.saveId).not.toBe(draft.saveId);
});

it('continues to import when an older checkpoint has saved its goal during vault creation', async () => {
  const { draft, ledger } = savedBudget('create');
  const { host } = await welcome('existing', ledger);

  expect(host.querySelector('h1')?.textContent).toContain('Import movements');
  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'import' });
});
