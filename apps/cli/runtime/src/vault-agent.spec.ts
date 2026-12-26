import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';

import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import type { AccountCredentials } from './account-credential';
import { maxUnlockDuration, vaultCommand } from './vault-protocol';
import { parseDuration } from './vault-cli';
import { VaultAgent } from './vault-agent';
import { RuntimeCustody } from './vault-custody';
import { VaultHttp, VaultHttpError } from './vault-http';
import { VaultLedger } from './vault-ledger';
import * as membership from './vault-membership';
import type { Enrollment, FileVaultStorage } from './vault-storage';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

function setup(household = false) {
  const origin = 'http://localhost:8080';
  const ownerId = crypto.randomUUID();
  const key = { ...vaultLocalKey({ tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() }), generation: 1 };
  const binding = { ownerId, origin, key, deviceId: crypto.randomUUID() };
  const enrollment = { binding } as Enrollment;
  const storage = {
    enrollment,
    unit: vi.fn(async () => undefined),
    revoked: false,
    reset: vi.fn(async (revoked: boolean) => {
      storage.revoked = revoked;
    }),
  };
  const custody = {
    binding,
    device: { sign: vi.fn() },
    unlockDevice: vi.fn(),
    vault: {
      writer: { begin: vi.fn() },
      unlock: vi.fn(),
      state: 'ready',
    },
    close: vi.fn(),
  } as unknown as RuntimeCustody;
  const watching = deferred<void>();
  const socket = Object.assign(new EventEmitter(), {
    connected: true,
    connect: () => watching.resolve(),
    disconnect: vi.fn(),
  });
  const roster = {
    key,
    epoch: 1,
    phase: 'ready',
    household: household ? true : undefined,
    membership: { ownerId, records: [] },
    devices: [],
  } satisfies membership.Roster;
  const api = { origin, ownerId, csrf: 'synthetic', socket: async () => socket, roster: async () => roster };
  const head: MembershipHead = {
    key,
    ownerId,
    pin: { epoch: 1, checkpoint: '0'.repeat(64) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const open = vi.spyOn(VaultHttp, 'open').mockResolvedValue(api as unknown as VaultHttp);

  vi.spyOn(RuntimeCustody, 'open').mockResolvedValue(custody);
  vi.spyOn(membership, 'initialRoster').mockResolvedValue(roster);
  const installGrants = vi.spyOn(membership, 'installGrants').mockResolvedValue({ head, records: [] });

  vi.spyOn(VaultLedger.prototype, 'sync').mockResolvedValue(undefined);
  const agent = new VaultAgent({} as AccountCredentials, origin, storage as unknown as FileVaultStorage, household);
  const invoke = (command: unknown, signal = new AbortController().signal) =>
    agent.invoke(
      command,
      () => undefined,
      async () => undefined,
      signal,
      { approve: async (digest) => digest },
    );

  vi.useFakeTimers();

  const unlock = async (milliseconds = 60_000) => {
    await expect(invoke({ kind: 'unlock', pin: '024681', milliseconds })).resolves.toEqual({
      status: 'unlocked',
    });

    await watching.promise;
  };
  const cleanup = () => {
    agent.lock();
    vi.useRealTimers();
    vi.restoreAllMocks();
  };

  return { cleanup, unlock, invoke, socket, open, installGrants, head, storage };
}

it('bootstraps after a vault hint refreshes grants while keeping user commands exclusive', async () => {
  const { cleanup, unlock, invoke, socket, installGrants, head } = setup();
  const bootstrap = vi.spyOn(VaultLedger.prototype, 'bootstrap').mockResolvedValue('applied');
  const refreshStarted = deferred<void>();
  const refresh = deferred<{ head: MembershipHead; records: [] }>();

  try {
    await unlock();

    installGrants.mockImplementationOnce(() => {
      refreshStarted.resolve();

      return refresh.promise;
    });
    socket.emit('vault:changed');

    await vi.advanceTimersByTimeAsync(0);

    await refreshStarted.promise;

    const result = invoke({
      kind: 'bootstrap',
      plan: {
        accounts: [{ name: 'Synthetic savings', currency: 'MXN', openingMinor: '100' }],
        transactions: [],
        budgets: [],
      },
    }).catch((error: unknown) => error);

    await expect(invoke({ kind: 'vault-status' })).rejects.toThrow('busy');

    expect(bootstrap).not.toHaveBeenCalled();

    refresh.resolve({ head, records: [] });

    await expect(result).resolves.toEqual({ status: 'applied' });

    expect(bootstrap).toHaveBeenCalledOnce();
  } finally {
    cleanup();
    refresh.resolve({ head, records: [] });
  }
});

it.each([
  ['a network failure', new TypeError('fetch failed')],
  ['a timeout', new DOMException('Timed out', 'TimeoutError')],
  ['a rate limit', new VaultHttpError(429, 'rate_limited')],
  ['a server error', new VaultHttpError(503)],
  ['a pending rotation', new Error('rotation_pending')],
])('keeps the household unlocked after %s during reconciliation', async (_failure, error) => {
  const { cleanup, unlock, invoke, socket, open } = setup(true);

  try {
    await unlock();

    open.mockRejectedValueOnce(error);
    socket.emit('vault:changed');

    await vi.advanceTimersByTimeAsync(0);

    expect(open).toHaveBeenCalledTimes(2);

    await expect(invoke({ kind: 'vault-status' })).resolves.toEqual({ status: 'unlocked' });
  } finally {
    cleanup();
  }
});

it('reports an aborted household command and keeps the household unlocked', async () => {
  const { cleanup, unlock, invoke, open } = setup(true);
  const controller = new AbortController();

  try {
    await unlock();

    open.mockImplementationOnce(async (_credentials, _origin, signal) => {
      controller.abort();
      signal.throwIfAborted();

      throw new Error('Expected an aborted signal');
    });

    await expect(invoke({ kind: 'household-read', read: { query: 'month' } }, controller.signal)).rejects.toMatchObject(
      { name: 'AbortError' },
    );

    await expect(invoke({ kind: 'vault-status' })).resolves.toEqual({ status: 'unlocked' });
  } finally {
    cleanup();
  }
});

it('locks the household and revokes the enrollment when reconciliation reports lost membership', async () => {
  const { cleanup, unlock, invoke, socket, open, storage } = setup(true);

  try {
    await unlock();

    open.mockRejectedValueOnce(new VaultHttpError(403, 'scope_access_denied'));
    socket.emit('vault:changed');

    await vi.advanceTimersByTimeAsync(0);

    expect(storage.reset).toHaveBeenCalledWith(true);

    await expect(invoke({ kind: 'vault-status' })).resolves.toEqual({ status: 'revoked' });

    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
  }
});

it('documents a supported Household unlock duration', async () => {
  const docs = await readFile(new URL('../../../../docs/runtime.md', import.meta.url), 'utf8');
  const example = /`nive household unlock \[--for (\S+)\]`/.exec(docs);

  expect(example).not.toBeNull();
  expect(parseDuration(example![1])).toBe(maxUnlockDuration);
});

it('caps an active runtime session at one hour even with continued vault use', async () => {
  const { cleanup, invoke, unlock } = setup(true);

  try {
    expect(parseDuration('60m')).toBe(maxUnlockDuration);
    expect(() => parseDuration('61m')).toThrow('invalid_duration');
    expect(vaultCommand.safeParse({ kind: 'unlock', pin: '024681', milliseconds: maxUnlockDuration + 1 }).success).toBe(
      false,
    );

    await unlock(maxUnlockDuration);

    await vi.advanceTimersByTimeAsync(maxUnlockDuration - 1000);

    await expect(invoke({ kind: 'vault-status' })).resolves.toMatchObject({ status: 'unlocked' });

    await vi.advanceTimersByTimeAsync(1000);

    await expect(invoke({ kind: 'vault-status' })).resolves.toMatchObject({ status: 'locked' });
  } finally {
    cleanup();
  }
});
