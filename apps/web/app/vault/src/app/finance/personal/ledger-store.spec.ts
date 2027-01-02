import { Session } from '@nive/web-angular/auth/session/session';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { addAccount, emptyLedger, LedgerUpgradeRequired, type Ledger } from '@nive/finance';
import { VaultError } from '@visomi-stack/shared-db';

import { personalLedgerObjectId } from '../../db/vault-contracts';
import { VaultWorkspace } from '../../db/vault-workspace';
import { PaymentReminders } from '../../notifications/payment-reminders';

import { LedgerStore } from './ledger-store';

const target = { tenantId: 'tenant', scopeId: 'scope', objectId: personalLedgerObjectId };
const account = { name: 'Synthetic account', currency: 'MXN' as const, openingMinor: '0' };
const reference = '55555555-5555-4555-8555-555555555555';
const add = (ledger: ReturnType<typeof emptyLedger>) => addAccount(ledger, reference, account);

function setup() {
  const vaultReady = signal(false);
  const object = signal<{ text: string | null; revision: number } | null>(null);
  let stored = { text: null as string | null, revision: 0 };
  const readObject = vi.fn(async () => object.set(stored));
  const savePersonalLedger = vi.fn(async (ledger: Ledger, revision: number, authorized: () => void) => {
    authorized();

    if (stored.revision !== revision) {
      throw new VaultError('revision-conflict');
    }

    stored = { text: JSON.stringify(ledger), revision: revision + 1 };
    object.set(stored);
  });
  const workspace = {
    target: () => target,
    bindingLoaded: () => true,
    unlockMethod: () => 'pin-argon2id',
    vaultReady,
    detectPersonal: vi.fn(),
    openPersonal: vi.fn(async () => {
      vaultReady.set(true);
      object.set(stored);
    }),
    lock: () => {
      vaultReady.set(false);
      object.set(null);
    },
    savePersonalLedger,
    syncAvailable: signal(true),
    privateResource: { object, readObject, guard: () => vaultReady, synchronized: signal(true) },
  };

  const session = new AbortController();
  const removeScheduled = vi.fn().mockResolvedValue(undefined);

  TestBed.configureTestingModule({
    providers: [
      LedgerStore,
      { provide: VaultWorkspace, useValue: workspace },
      { provide: Session, useValue: { cancellation: () => session.signal } },
      { provide: PaymentReminders, useValue: { removeScheduled } },
    ],
  });

  return {
    store: TestBed.inject(LedgerStore),
    workspace,
    readObject,
    savePersonalLedger,
    removeScheduled,
    replacePayload: (payload: unknown, revision: number) => {
      stored = { text: JSON.stringify(payload), revision };
    },
    replace: (name: string) => {
      stored = {
        text: JSON.stringify(addAccount(emptyLedger(), crypto.randomUUID(), { ...account, name })),
        revision: 1,
      };
    },
    syncHint: () => object.set(stored),
  };
}

it('keeps the legacy revision on read and passes the full ledger to personal storage on edit', async () => {
  const { store, savePersonalLedger, replacePayload } = setup();
  const legacy = { ...emptyLedger(), version: 2 as const };

  replacePayload({ version: 2, accounts: [], movements: [] }, 4);

  await store.open();

  await expect(store.runtimeSnapshot()).resolves.toEqual({ ledger: legacy, revision: 4 });

  expect(savePersonalLedger).not.toHaveBeenCalled();

  await store.update(add);

  expect(savePersonalLedger).toHaveBeenCalledWith(
    add({ ...emptyLedger(), version: 2 }),
    4,
    expect.any(Function),
    undefined,
    undefined,
  );

  expect(store.revision()).toBe(5);
});

it('rejects a write reviewed against v1 after a v2 revision syncs', async () => {
  const { store, savePersonalLedger, replacePayload } = setup();

  replacePayload({ version: 2, accounts: [], movements: [] }, 4);

  await store.open();

  const revision = store.revision();
  const updated = addAccount(emptyLedger(), crypto.randomUUID(), { ...account, profile: { kind: 'savings' } });

  replacePayload(updated, 5);

  await expect(store.update(add, () => true, revision)).rejects.toMatchObject({ code: 'revision-conflict' });

  expect(savePersonalLedger).not.toHaveBeenCalled();
  expect(store.ledger()).toEqual(updated);
});

it('reports an unsupported payload separately from malformed data and refuses to write either', async () => {
  const { store, replacePayload, syncHint, savePersonalLedger } = setup();

  replacePayload({ version: 3, syntheticField: [] }, 5);

  await expect(store.open()).rejects.toBeInstanceOf(LedgerUpgradeRequired);

  expect(store.upgradeRequired()).toBe(true);
  expect(store.ledger()).toBeNull();

  await expect(store.update(add)).rejects.toBeInstanceOf(LedgerUpgradeRequired);

  replacePayload({ version: 2, accounts: null }, 6);
  syncHint();

  expect(store.upgradeRequired()).toBe(false);
  expect(() => store.requireReady()).toThrow(expect.objectContaining({ code: 'corrupt' }));
  expect(savePersonalLedger).not.toHaveBeenCalled();
});

it('detects and opens the shared vault, creates the ledger on the first update, and reopens it', async () => {
  const { store, workspace, readObject, savePersonalLedger } = setup();
  const pin = new Uint8Array(6);

  await store.detect();

  expect(workspace.detectPersonal).toHaveBeenCalledOnce();
  expect(store.configured()).toBe(true);
  expect(store.unlockMethod()).toBe('pin-argon2id');

  await store.open(pin);

  expect(workspace.openPersonal).toHaveBeenCalledWith(pin);
  expect(store.ledger()).toEqual(emptyLedger());

  await store.update(add);

  expect(savePersonalLedger).toHaveBeenCalledWith(add(emptyLedger()), 0, expect.any(Function), undefined, undefined);
  expect(store.ledger()).toEqual(add(emptyLedger()));

  store.lock();
  expect(store.ledger()).toBeNull();

  await store.open(pin);

  await expect(store.refresh()).resolves.toEqual(add(emptyLedger()));

  expect(readObject).toHaveBeenCalledWith(target);

  await expect(store.runtimeSnapshot()).resolves.toEqual({ ledger: add(emptyLedger()), revision: 1 });
});

it('rereads and publishes the latest ledger before surfacing a revision conflict', async () => {
  const { store, replace, readObject } = setup();

  await store.open();

  await expect(
    store.update((ledger) => {
      replace('Concurrent account');

      return add(ledger);
    }),
  ).rejects.toMatchObject({ code: 'revision-conflict' });

  expect(readObject).toHaveBeenCalledTimes(2);
  expect(store.ledger()?.accounts.map(({ name }) => name)).toEqual(['Concurrent account']);
});

it('rejects a stale edit when another local snapshot replaces it at the same server revision', async () => {
  const { store, readObject, replace, syncHint } = setup();

  replace('Original draft');

  await store.open();

  let finishRead!: () => void;

  readObject.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finishRead = resolve;
    }),
  );
  const saving = store.update(add);

  finishRead();
  queueMicrotask(() => {
    replace('Concurrent draft');
    syncHint();
  });

  await expect(saving).rejects.toMatchObject({ code: 'revision-conflict' });

  expect(store.revision()).toBe(1);
  expect(store.ledger()?.accounts.map(({ name }) => name)).toEqual(['Concurrent draft']);
});

it('keeps a rejected runtime review from enqueueing a write', async () => {
  const { store, savePersonalLedger } = setup();

  await store.open();

  await expect(store.update(add, () => false)).rejects.toMatchObject({ code: 'stale-operation' });

  expect(savePersonalLedger).not.toHaveBeenCalled();
  expect(store.ledger()).toEqual(emptyLedger());
});

it('cannot read or update while locked and invalidates an open runtime guard', async () => {
  const { store } = setup();

  await store.open();

  const current = store.guardReady();

  store.lock();

  expect(current()).toBe(false);
  expect(store.ready()).toBe(false);
  expect(store.ledger()).toBeNull();
  expect(() => store.requireReady()).toThrow(expect.objectContaining({ code: 'locked' }));

  await expect(store.refresh()).rejects.toMatchObject({ code: 'locked' });

  await expect(store.update(add)).rejects.toMatchObject({ code: 'locked' });
});

it('publishes a remote ledger applied by the shared vault sync hint', async () => {
  const { store, replace, syncHint, readObject } = setup();

  await store.open();

  replace('Remote account');
  expect(store.ledger()).toEqual(emptyLedger());

  syncHint();

  expect(store.ledger()?.accounts.map(({ name }) => name)).toEqual(['Remote account']);
  expect(readObject).not.toHaveBeenCalled();
});

it('rejects an approved import revision before transforming the refreshed ledger', async () => {
  const { store, replace, savePersonalLedger } = setup();

  await store.open();

  const revision = store.revision()!;
  const transform = vi.fn(add);

  replace('Concurrent account');

  await expect(store.update(transform, () => true, revision)).rejects.toMatchObject({ code: 'revision-conflict' });

  expect(transform).not.toHaveBeenCalled();
  expect(savePersonalLedger).not.toHaveBeenCalled();
  expect(store.ledger()?.accounts.map(({ name }) => name)).toEqual(['Concurrent account']);
});

it('removes the scheduled reference after a confirmed debt removal, without blocking ledger changes', async () => {
  const { store, workspace, replacePayload, syncHint, removeScheduled } = setup();
  const before = addAccount(emptyLedger(), reference, {
    ...account,
    openingMinor: '-100',
    profile: { kind: 'debt', subtype: 'fixed_loan', paymentDay: 12, annualRateBps: 100, fixedPaymentMinor: '10' },
  });

  replacePayload(before, 1);

  await store.open();

  TestBed.tick();

  workspace.syncAvailable.set(false);
  replacePayload(emptyLedger(), 2);
  syncHint();
  TestBed.tick();
  expect(removeScheduled).not.toHaveBeenCalled();

  workspace.syncAvailable.set(true);
  TestBed.tick();

  await Promise.resolve();

  expect(removeScheduled).toHaveBeenCalledWith(new Set([reference]));
  expect(store.ledger()?.accounts).toEqual([]);
});

it('cleans up an already archived debt once and retains ledger access if cleanup fails', async () => {
  const { store, replacePayload, syncHint, removeScheduled } = setup();
  const original = addAccount(emptyLedger(), reference, {
    ...account,
    openingMinor: '-100',
    profile: { kind: 'debt', subtype: 'fixed_loan', paymentDay: 12, annualRateBps: 100, fixedPaymentMinor: '10' },
  });
  const archived = { ...original, accounts: original.accounts.map((entry) => ({ ...entry, archived: true })) };

  removeScheduled.mockRejectedValueOnce(new Error('synthetic cleanup failure'));
  replacePayload(archived, 1);

  await store.open();

  TestBed.tick();

  await Promise.resolve();

  expect(removeScheduled).toHaveBeenCalledExactlyOnceWith(new Set([reference]));

  replacePayload(archived, 2);
  syncHint();
  TestBed.tick();

  await Promise.resolve();

  expect(removeScheduled).toHaveBeenCalledOnce();
  expect(store.ledger()?.accounts[0]).toMatchObject({ id: reference, archived: true });
});
