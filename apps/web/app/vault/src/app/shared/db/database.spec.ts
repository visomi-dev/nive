import { DOCUMENT } from '@angular/common';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  IndexedDbReplicaStorage,
  IndexedDbVaultStorage,
  type ReplicaMemory,
} from '@visomi-stack/web-frontend-db/storage';
import { type WrappingContext } from '@visomi-stack/shared-db';
import { Session } from '@nive/web-angular/auth/session/session';

import { VaultSyncStatus } from '../vault/vault-sync-status';

import { ClientDatabase, VAULT_DATABASE_NAMESPACE } from './database';

const owner = '11111111-1111-4111-8111-111111111111';

function fixture(browser = true, namespace?: string) {
  const user = signal({ id: owner });
  const version = signal(0);
  const factory = {};
  const full = signal(true);
  const networkOnline = signal(true);
  const useMemory = vi.fn<(memory: ReplicaMemory) => void>();
  const view = { indexedDB: factory, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  const close = vi.fn();
  const openVault = vi
    .spyOn(IndexedDbVaultStorage, 'open')
    .mockResolvedValue({ close } as unknown as IndexedDbVaultStorage);
  const openReplica = vi
    .spyOn(IndexedDbReplicaStorage, 'open')
    .mockResolvedValue({ close, useMemory } as unknown as IndexedDbReplicaStorage);

  TestBed.configureTestingModule({
    providers: [
      { provide: DOCUMENT, useValue: { defaultView: browser ? view : null } },
      { provide: Session, useValue: { user, operationVersion: version, full } },
      { provide: VaultSyncStatus, useValue: { networkOnline } },
      ...(namespace ? [{ provide: VAULT_DATABASE_NAMESPACE, useValue: namespace }] : []),
    ],
  });

  return {
    database: TestBed.inject(ClientDatabase),
    factory,
    user,
    full,
    networkOnline,
    version,
    close,
    openVault,
    openReplica,
    useMemory,
    view,
  };
}

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
});

it('opens databases lazily for the authenticated account and leaves connection lifetime with the consumer', async () => {
  const f = fixture();

  expect(f.openVault).not.toHaveBeenCalled();
  expect(f.openReplica).not.toHaveBeenCalled();

  const vault = await f.database.vault(owner);
  const replica = await f.database.replica(owner);

  expect(f.openVault).toHaveBeenCalledWith(f.factory, `g1:${owner}`, { localPasskeys: true });
  expect(f.openReplica).toHaveBeenCalledWith(f.factory, `g1:${owner}`);
  expect(f.close).not.toHaveBeenCalled();
  vault.close();
  replica.close();
  expect(f.close).toHaveBeenCalledTimes(2);
});

it('does not open IndexedDB on the server or for another account', async () => {
  const f = fixture(false);

  await expect(f.database.vault(owner)).rejects.toMatchObject({ code: 'unavailable' });

  await expect(f.database.replica('22222222-2222-4222-8222-222222222222')).rejects.toMatchObject({
    code: 'unavailable',
  });

  expect(f.openVault).not.toHaveBeenCalled();
  expect(f.openReplica).not.toHaveBeenCalled();
});

it('keeps alternate wrappers in the isolated vault namespace', async () => {
  const f = fixture(true, 'reference-demo');
  const vault = await f.database.vault(owner);
  const replica = await f.database.replica(owner);

  expect(f.openVault).toHaveBeenCalledWith(f.factory, `g1:${owner}:reference-demo`, { localPasskeys: true });
  expect(f.openReplica).toHaveBeenCalledWith(f.factory, `g1:${owner}`);

  vault.close();
  replica.close();
});

it.each(['navigation', 'account', 'destroy'] as const)(
  'closes a connection that finishes opening after $0 invalidates its consumer',
  async (reason) => {
    const f = fixture();
    let resolve!: (storage: IndexedDbReplicaStorage) => void;

    f.openReplica.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const controller = new AbortController();
    const opening = f.database.replica(owner, controller.signal);
    const rejected = expect(opening).rejects.toMatchObject({ code: 'stale-operation' });

    await vi.waitFor(() => expect(f.openReplica).toHaveBeenCalledTimes(1));

    if (reason === 'navigation') {
      controller.abort();
    } else if (reason === 'account') {
      f.version.set(1);
    } else {
      TestBed.resetTestingModule();
    }

    resolve({ close: f.close } as unknown as IndexedDbReplicaStorage);

    await rejected;

    expect(f.close).toHaveBeenCalledTimes(1);
  },
);

it('ends a stalled vault database open and closes the connection if it arrives later', async () => {
  vi.useFakeTimers();
  const f = fixture();
  let finishOpen!: (storage: IndexedDbVaultStorage) => void;
  const native = new Promise<IndexedDbVaultStorage>((resolve) => {
    finishOpen = resolve;
  });
  const failed = vi.fn();

  f.openVault.mockReturnValueOnce(native);

  const opening = f.database.vault(owner).catch(failed);

  try {
    await vi.waitFor(() => expect(f.openVault).toHaveBeenCalledOnce());

    await vi.advanceTimersByTimeAsync(15_000);

    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'unavailable' }));

    await expect(f.database.vault(owner)).resolves.toEqual({ close: f.close });

    expect(f.close).not.toHaveBeenCalled();
  } finally {
    finishOpen({ close: f.close } as unknown as IndexedDbVaultStorage);

    await opening;

    await vi.advanceTimersByTimeAsync(0);

    vi.useRealTimers();
  }

  expect(f.close).toHaveBeenCalledOnce();
});

const binding: WrappingContext = {
  ownerId: owner,
  deviceId: '22222222-2222-4222-8222-222222222222',
  origin: 'https://synthetic.example.test',
  method: 'pin-argon2id',
  methodId: 'synthetic-pin',
  key: {
    product: 'synthetic-example',
    domain: 'private-resources',
    scope: { kind: 'resource', tenantId: owner, groupId: null, resourceId: owner },
    generation: 1,
  },
};

async function holdWrite(f: ReturnType<typeof fixture>) {
  await f.database.replica(owner, undefined, binding);

  const [[memory]] = f.useMemory.mock.calls;

  await memory.write(
    async (tables) => {
      await tables.table<{ value: string }>('outbox').put({ value: 'synthetic pending write' }, memory.id);
    },
    { pins: new Map(), units: new Map(), outbox: new Map() },
  );

  return memory;
}

it('only shows the notice after going offline or a send failing and protects the write throughout', async () => {
  const f = fixture();
  const memory = await holdWrite(f);

  expect(f.database.hasVolatileWrite()).toBe(true);
  expect(f.database.volatileNotice()).toBe(false);

  f.networkOnline.set(false);
  expect(f.database.volatileNotice()).toBe(true);

  f.networkOnline.set(true);
  expect(f.database.volatileNotice()).toBe(false);

  f.database.volatileSendFailed(memory.id, true);
  expect(f.database.volatileNotice()).toBe(true);
  expect(f.database.volatileRetryBlocked(memory.id)).toBe(false);

  f.database.volatileSendFailed(memory.id, false);
  expect(f.database.volatileRetryBlocked(memory.id)).toBe(true);

  await memory.write(async (tables) => tables.outbox.delete(memory.id));

  expect(f.database.volatileNotice()).toBe(false);
  expect(f.database.hasVolatileWrite()).toBe(false);
});

it.each(['sign-out', 'account change', 'deleted scope', 'replacement device'] as const)(
  'releases a held write and invalidates its old connections on $0',
  async (reason) => {
    const f = fixture();
    const memory = await holdWrite(f);

    if (reason === 'sign-out') {
      f.full.set(false);
    } else if (reason === 'account change') {
      f.user.set({ id: '33333333-3333-4333-8333-333333333333' });
    } else if (reason === 'deleted scope') {
      f.database.discardReplica(owner, binding.key);
    } else {
      await f.database.replica(owner, undefined, { ...binding, key: { ...binding.key, generation: 2 } });

      expect(f.useMemory).toHaveBeenLastCalledWith(memory);
      expect(f.database.hasVolatileWrite()).toBe(true);

      await f.database.replica(owner, undefined, { ...binding, deviceId: owner });
    }

    TestBed.tick();

    expect(memory.active).toBe(false);
    expect(memory.cancellation.aborted).toBe(true);
    expect(() => memory.assertCurrent()).toThrow('stale-operation');
    expect(f.database.hasVolatileWrite()).toBe(false);
    expect(f.database.volatileNotice()).toBe(false);
  },
);
