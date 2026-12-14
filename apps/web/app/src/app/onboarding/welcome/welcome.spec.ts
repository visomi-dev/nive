import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { Session } from '../../auth/session/session';
import { VaultWorkspace } from '../../db/vault-workspace';
import { LedgerStore } from '../../finance/personal/ledger-store';
import { WelcomeEntry } from '../welcome-entry';

import { defaultCheckpoint, writeCheckpoint } from './welcome-checkpoint';
import { Welcome } from './welcome';

const account = 'synthetic-account';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

async function welcome() {
  const state = signal('new');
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
        { provide: LedgerStore, useValue: { ledger: () => null } },
        { provide: WelcomeEntry, useValue: { state, detect: async () => undefined } },
      ],
    },
  });
  const fixture = TestBed.createComponent(Welcome);

  await fixture.whenStable();

  return { fixture, state, host: fixture.nativeElement as HTMLElement };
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

  expect(host.querySelector('h1')?.textContent).toContain('Unlock your vault');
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
