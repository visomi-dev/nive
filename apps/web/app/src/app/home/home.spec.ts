import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { emptyLedger, type Ledger } from '@nive/finance';

import { VaultWorkspace } from '../db/vault-workspace';
import { LedgerStore } from '../finance/personal/ledger-store';
import { WelcomeEntry } from '../onboarding/welcome-entry';

import { Home } from './home';

it('offers setup only for a verified empty account and offers unlock for a locked vault', async () => {
  const target = signal<object | null>(null);
  const loaded = signal(false);
  const detectPersonal = vi.fn().mockResolvedValue(undefined);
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
            detectPersonal,
            objectBackups: () => true,
            canInitialize: () => false,
            pendingPersonalSetup: () => false,
            vaultReady: ready,
            privateResource: {
              synchronized,
              pending: () => false,
              conflict: () => null,
              recovery: { recoveryDownload: () => '' },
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
  const setup = () => host.querySelector('a[href="/welcome/agent"]');

  await fixture.whenStable();

  expect(setup()).toBeNull();

  loaded.set(true);

  await fixture.whenStable();

  expect(setup()?.textContent?.trim()).toBe('Connect my agent');

  target.set({});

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
  expect(detectPersonal).toHaveBeenCalledWith(true);

  const date = new Date();
  const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

  ledger.update((value) => ({
    ...value!,
    budgets: [
      {
        accountId: value!.accounts[0].id,
        category: 'Monthly spending',
        limitMinor: '1200000',
        basisMonths: [],
        month,
      },
    ],
  }));

  await fixture.whenStable();

  const progress = host.querySelector<HTMLProgressElement>('article progress');

  expect(progress?.labels?.[0].textContent?.replaceAll(/\s+/g, ' ').trim()).toBe(
    '$0.00 of $12,000.00 MXN spent this month',
  );

  expect(progress?.value).toBe(0);
  expect(progress?.max).toBe(1200000);
  expect(host.querySelector('a[href="/personal#personal-budgets"]')).not.toBeNull();
});
