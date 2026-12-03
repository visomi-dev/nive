import { DOCUMENT } from '@angular/common';
import { TestBed } from '@angular/core/testing';
import { addAccount, emptyLedger, type Ledger } from '@nive/finance';
import { VaultError, type KeyDomain, type WrappingContext } from '@visomi-stack/shared-db';

import { Session } from '../../auth/session/session';
import { ClientDatabase } from '../../shared/db/database';
import { VaultSession } from '../../shared/vault/vault-session';

import { LedgerStore } from './ledger-store';

function setup(method: WrappingContext['method'] | null = 'passkey-prf') {
  const ownerId = 'f3fb5025-6b05-4450-b65a-c9c5cfcd40ab';
  const accountId = 'b9d75762-922a-4525-96dc-2d34448ad465';
  const externalChange = addAccount(emptyLedger(), accountId, {
    name: 'Remote test account',
    currency: 'MXN',
    openingMinor: '0',
  });
  let saved: Ledger | undefined;
  let opened = false;
  const storage = { getUnit: vi.fn(), putUnit: vi.fn(), close: vi.fn() };
  const vault = {
    localBinding: vi.fn(async (key: KeyDomain) => (method ? { key, ownerId, method } : undefined)),
    connect: vi.fn(async () => {
      opened = true;
    }),
    lockContext: vi.fn(() => {
      opened = false;
    }),
    isSelected: () => true,
    isOpen: () => opened,
    readTextEnvelope: async () => JSON.stringify(saved),
    prepare: vi.fn(),
  };

  const externalSave = () => {
    saved = externalChange;
    storage.getUnit.mockResolvedValue({
      context: {
        key: {
          product: 'nive',
          domain: 'personal-ledger',
          scope: { kind: 'tenant', tenantId: ownerId },
          generation: 1,
        },
        target: { kind: 'tenant', tenantId: ownerId },
        objectId: '8d1d93a7-0c32-4cea-9e21-729ba9e87cc1',
        schemaVersion: 1,
        revision: 1,
        kind: 'snapshot',
        previousCheckpoint: null,
      },
    });
  };

  TestBed.configureTestingModule({
    providers: [
      LedgerStore,
      {
        provide: DOCUMENT,
        useValue: {
          defaultView: {
            isSecureContext: true,
            location: { hostname: 'localhost', origin: 'http://localhost' },
            crypto,
          },
        },
      },
      {
        provide: Session,
        useValue: { user: () => ({ id: ownerId }), full: () => true, cancellation: () => new AbortController().signal },
      },
      { provide: ClientDatabase, useValue: { vault: async () => storage } },
      { provide: VaultSession, useValue: vault },
    ],
  });
  const store = TestBed.inject(LedgerStore);

  return { store, storage, vault, externalSave, externalChange };
}

it('refreshes the ledger when an approval rejects the saved snapshot as stale', async () => {
  const { store, storage, externalSave, externalChange } = setup();

  await store.open();

  const before = store.ledger();

  externalSave();

  await expect(
    store.update((current) => {
      if (JSON.stringify(current) !== JSON.stringify(before)) {
        throw new Error('stale_review');
      }

      return current;
    }),
  ).rejects.toThrow('stale_review');

  expect(store.ledger()).toEqual(externalChange);
  expect(storage.putUnit).not.toHaveBeenCalled();
});

it('refreshes after a concurrent write wins the revision check', async () => {
  const { store, storage, externalSave, externalChange } = setup();

  await store.open();

  storage.putUnit.mockImplementation(async () => {
    externalSave();

    throw new VaultError('revision-conflict');
  });

  await expect(store.update((ledger) => ({ ...ledger }))).rejects.toMatchObject({ code: 'revision-conflict' });

  expect(store.ledger()).toEqual(externalChange);
  expect(storage.putUnit).toHaveBeenCalledTimes(1);
});

it('leaves first-use state unknown when a saved snapshot has no local binding', async () => {
  const { store, externalSave } = setup(null);

  externalSave();

  await expect(store.detect()).rejects.toMatchObject({ code: 'recovery-required' });

  expect(store.configured()).toBeNull();
});

it('distinguishes a vault read error from an empty workspace', async () => {
  const { store, storage } = setup(null);

  storage.getUnit.mockRejectedValueOnce(new VaultError('unavailable'));

  await expect(store.detect()).rejects.toMatchObject({ code: 'unavailable' });

  expect(store.configured()).toBeNull();

  await store.detect();

  expect(store.configured()).toBe(false);
});

it('opens an existing passkey binding without a PIN', async () => {
  const { store, vault } = setup();

  await store.detect();

  expect(store.unlockMethod()).toBe('passkey-prf');

  await store.open();

  expect(vault.connect).toHaveBeenCalledWith(expect.objectContaining({ method: 'passkey-prf' }), 'localhost', false, {
    pin: undefined,
  });

  expect(store.ready()).toBe(true);
});

it('initializes a PIN binding without browser credentials', async () => {
  const { store, vault } = setup(null);
  const pin = new TextEncoder().encode('048261');

  await store.open(pin);

  expect(vault.connect).toHaveBeenCalledWith(
    expect.objectContaining({ method: 'pin-argon2id', methodId: expect.stringMatching(/^[\w-]{43}$/) }),
    'localhost',
    true,
    { pin },
  );

  expect(store.unlockMethod()).toBe('pin-argon2id');
  expect(store.ledger()).toEqual(emptyLedger());
});

it('opens the existing PIN binding without reinitializing the vault', async () => {
  const { store, vault, externalSave, externalChange } = setup('pin-argon2id');
  const pin = new TextEncoder().encode('048261');

  externalSave();

  await store.detect();

  expect(store.unlockMethod()).toBe('pin-argon2id');

  await store.open(pin);

  expect(vault.connect).toHaveBeenCalledWith(expect.objectContaining({ method: 'pin-argon2id' }), 'localhost', false, {
    pin,
  });

  expect(store.ledger()).toEqual(externalChange);
});

it('keeps the existing PIN vault locked when the PIN fails verification', async () => {
  const { store, storage, vault, externalSave, externalChange } = setup('pin-argon2id');
  const wrongPin = new TextEncoder().encode('999999');

  externalSave();
  vault.connect.mockRejectedValueOnce(new VaultError('corrupt'));

  await expect(store.open(wrongPin)).rejects.toMatchObject({ code: 'corrupt' });

  expect(vault.lockContext).toHaveBeenCalledWith(expect.objectContaining({ method: 'pin-argon2id' }));
  expect(store.ledger()).toBeNull();
  expect(store.unlockMethod()).toBe('pin-argon2id');
  expect(storage.putUnit).not.toHaveBeenCalled();

  const pin = new TextEncoder().encode('048261');

  await store.open(pin);

  expect(store.ledger()).toEqual(externalChange);
});

it('refuses to initialize a PIN binding over a saved snapshot with no local binding', async () => {
  const { store, vault, externalSave } = setup(null);
  const pin = new TextEncoder().encode('048261');

  externalSave();

  await expect(store.open(pin)).rejects.toMatchObject({ code: 'recovery-required' });

  expect(vault.connect).not.toHaveBeenCalled();
});
