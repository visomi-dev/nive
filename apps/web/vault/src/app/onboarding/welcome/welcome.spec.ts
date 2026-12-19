import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { emptyLedger } from '@nive/finance';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultWorkspace } from '../../db/vault-workspace';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { LocalImport } from '../../finance/personal/local-import/local-import';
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
        { provide: WelcomeEntry, useValue: { state, detect: async () => undefined } },
      ],
    },
  });
  const fixture = TestBed.createComponent(Welcome);

  await fixture.whenStable();

  return { fixture, state, ledger, host: fixture.nativeElement as HTMLElement };
}

function savedBudget(step: WelcomeCheckpoint['step']) {
  const draft = { ...defaultCheckpoint(crypto.randomUUID()), step, method: 'import' as const };
  const ledger = {
    ...emptyLedger(),
    history: [{ requestId: draft.saveId, digest: '1'.repeat(64), results: [{ accountId: crypto.randomUUID() }] }],
  };

  writeCheckpoint(window, account, draft);

  return { draft, ledger };
}

it('preselects the spending, web and MXN 12,000 choices and discloses the scope', async () => {
  const { fixture, host } = await welcome();
  const choice = () => host.querySelector<HTMLInputElement>('input:checked')?.value;
  const next = async () => {
    host.querySelector<HTMLButtonElement>('button[type=submit]')!.click();

    await fixture.whenStable();
  };

  expect(host.querySelector('legend')?.textContent).toBe('What do you want to achieve?');
  expect(host.querySelectorAll('svg[aria-hidden=true]')).toHaveLength(3);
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

it('opens Import after the goal save, and Skip advances to Achievement', async () => {
  const { draft, ledger } = savedBudget('secure');
  const { fixture, host } = await welcome('existing', ledger);

  expect(host.querySelector('h1')?.textContent).toContain('Import movements');
  expect(host.textContent).toContain('Step 5 of 6');
  expect(host.querySelector('app-local-import input[type=file]')).not.toBeNull();
  expect(host.querySelector('app-local-import details')).toBeNull();
  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'import' });
  const importer = fixture.debugElement.query(By.directive(LocalImport)).injector.get(LocalImport);

  expect(importer.request()).toBe(draft.importId);

  const skip = [...host.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Skip import for now',
  );

  skip!.click();

  await fixture.whenStable();

  expect(readCheckpoint(window, account)).toEqual({ ...draft, step: 'achievement' });
  expect(host.querySelector('h1')?.textContent).toContain('Your budget is ready');
  expect(host.textContent).toContain('Step 6 of 6');
  expect(host.querySelector('app-local-import')).toBeNull();
  expect(host.textContent).not.toContain('movements imported');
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

  expect(readCheckpoint(window, account)).toEqual({ ...initial.draft, step: 'achievement' });
  expect(host.querySelector('h1')?.textContent).toContain('Your budget is ready');
  expect(host.textContent).toContain('1 movement imported');
});
