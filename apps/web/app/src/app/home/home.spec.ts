import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { emptyLedger, type Ledger } from '@nive/finance';

import { VaultWorkspace } from '../db/vault-workspace';
import { LedgerStore } from '../finance/personal/ledger-store';

import { Home } from './home';

it('offers setup only for a verified empty account and offers unlock for a locked vault', async () => {
  const target = signal<object | null>(null);
  const loaded = signal(false);
  const hasBinding = signal(false);
  const ready = signal(false);
  const synchronized = signal(false);
  const ledger = signal<Ledger | null>(null);

  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  TestBed.overrideComponent(Home, {
    set: {
      providers: [
        {
          provide: VaultWorkspace,
          useValue: {
            target,
            bindingLoaded: loaded,
            hasBinding,
            vaultReady: ready,
            privateResource: { synchronized, verifiedCursor: () => null },
          },
        },
        { provide: LedgerStore, useValue: { detect: async () => undefined, ledger } },
      ],
    },
  });
  const fixture = TestBed.createComponent(Home);
  const host = fixture.nativeElement as HTMLElement;
  const setup = () => host.querySelector('a[href="/welcome/agent"]');

  await fixture.whenStable();

  expect(setup()).toBeNull();

  loaded.set(true);

  await fixture.whenStable();

  expect(setup()?.textContent?.trim()).toBe('Connect my agent');

  target.set({});
  hasBinding.set(true);

  await fixture.whenStable();

  expect(setup()).toBeNull();
  expect(host.querySelector('a[href="/vault"]')?.textContent?.trim()).toBe('Unlock your vault');

  ready.set(true);
  ledger.set(emptyLedger());

  await fixture.whenStable();

  expect(setup()).toBeNull();

  synchronized.set(true);

  await fixture.whenStable();

  expect(setup()).not.toBeNull();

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

  expect(setup()).toBeNull();
});
