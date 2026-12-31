import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { emptyLedger, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { VaultWorkspace } from '../db/vault-workspace';
import { LedgerStore } from '../finance/personal/ledger-store';

import { isEmptyOnboardingLedger, WelcomeEntry } from './welcome-entry';

function setup() {
  const detectPersonal = vi.fn().mockResolvedValue(undefined);
  const target = signal<object | null>(null);
  const vaultReady = signal(false);
  const pendingPersonalSetup = signal(false);
  const hasDiscoveredHousehold = signal(false);
  const objectBackups = signal(true);
  const pending = signal(false);
  const synchronized = signal(false);
  const conflict = signal<object | null>(null);
  const ledger = signal<Ledger | null>(null);
  const upgradeRequired = signal(false);

  TestBed.configureTestingModule({
    providers: [
      WelcomeEntry,
      {
        provide: VaultWorkspace,
        useValue: {
          detectPersonal,
          target,
          vaultReady,
          pendingPersonalSetup,
          hasDiscoveredHousehold,
          objectBackups,
          bindingLoaded: () => true,
          canInitialize: () => false,
          privateResource: { synchronized, pending, conflict, recovery: { passphrase: () => '' } },
        },
      },
      { provide: LedgerStore, useValue: { ledger, upgradeRequired } },
    ],
  });

  return {
    entry: TestBed.inject(WelcomeEntry),
    detectPersonal,
    target,
    vaultReady,
    pendingPersonalSetup,
    hasDiscoveredHousehold,
    objectBackups,
    pending,
    synchronized,
    conflict,
    ledger,
    upgradeRequired,
  };
}

it('uses Household discovery only after Personal detection succeeds', async () => {
  const { entry, detectPersonal, hasDiscoveredHousehold } = setup();

  hasDiscoveredHousehold.set(true);
  expect(entry.hasHousehold()).toBe(false);

  await entry.detect();

  expect(entry.hasHousehold()).toBe(true);

  detectPersonal.mockRejectedValueOnce(new VaultError('unavailable'));

  await entry.detect();

  expect(entry.hasHousehold()).toBe(false);
});

it('requires verified discovery and distinguishes a pending personal setup', async () => {
  const { entry, detectPersonal, pendingPersonalSetup } = setup();

  expect(entry.state()).toBe('checking');

  await entry.detect();

  expect(detectPersonal).toHaveBeenCalledWith(true);
  expect(entry.state()).toBe('new');

  pendingPersonalSetup.set(true);
  expect(entry.state()).toBe('pending-setup');
});

it('allows choices after an empty directory is verified before backup policy is loaded', async () => {
  const { entry, objectBackups, target } = setup();

  objectBackups.set(false);

  await entry.detect();

  expect(entry.state()).toBe('new');

  target.set({});

  expect(entry.state()).toBe('unavailable');
});

it('distinguishes a locked vault, unsynchronized writes, corruption, and a schema upgrade', async () => {
  const { entry, target, vaultReady, pending, synchronized, ledger, upgradeRequired } = setup();

  target.set({});

  await entry.detect();

  expect(entry.state()).toBe('locked');

  vaultReady.set(true);
  expect(entry.state()).toBe('unavailable');

  pending.set(true);
  expect(entry.state()).toBe('pending-sync');

  pending.set(false);
  synchronized.set(true);
  expect(entry.state()).toBe('corrupt');

  upgradeRequired.set(true);
  expect(entry.state()).toBe('upgrade-required');

  upgradeRequired.set(false);
  ledger.set(emptyLedger());
  expect(entry.state()).toBe('empty');

  ledger.set({ ...emptyLedger(), bootstrapDigest: 'a'.repeat(64) });
  expect(entry.state()).toBe('existing');
});

it('does not prompt users to sync a usable ledger during a routine upload', async () => {
  const { entry, target, vaultReady, pending, ledger, conflict } = setup();

  target.set({});
  vaultReady.set(true);
  ledger.set({ ...emptyLedger(), bootstrapDigest: 'a'.repeat(64) });
  pending.set(true);

  await entry.detect();

  expect(entry.state()).toBe('pending-sync');
  expect(entry.homeIssue()).toBe('');

  conflict.set({ quota: true });

  expect(entry.state()).toBe('unavailable');
  expect(entry.homeIssue()).toBe('Your data is unavailable right now.');
});

it('keeps verified ledger data available while recovery enrollment refreshes the vault', async () => {
  const { entry, target, vaultReady, ledger, synchronized } = setup();

  target.set({});
  vaultReady.set(true);
  ledger.set({ ...emptyLedger(), bootstrapDigest: 'a'.repeat(64) });

  await entry.detect();

  expect(synchronized()).toBe(false);
  expect(entry.state()).toBe('existing');
});

it.each([new Error(), new VaultError('corrupt')])('fails closed when discovery rejects with %s', async (error) => {
  const { entry, detectPersonal } = setup();

  detectPersonal.mockRejectedValue(error);

  await entry.detect();

  expect(entry.state()).toBe(error instanceof VaultError ? 'corrupt' : 'unavailable');
});

it('counts optional ledger record types and historical writes as data', () => {
  expect(isEmptyOnboardingLedger(emptyLedger())).toBe(true);

  const records = [
    'accounts',
    'movements',
    'budgets',
    'imports',
    'carryovers',
    'shoppingLists',
    'debtPlans',
    'valuations',
    'goals',
    'goalContributionPlans',
    'history',
  ] satisfies (keyof Ledger)[];

  for (const key of records) {
    expect(isEmptyOnboardingLedger({ ...emptyLedger(), [key]: [{}] })).toBe(false);
  }
});
