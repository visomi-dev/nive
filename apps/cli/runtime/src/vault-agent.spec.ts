import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';

import * as sharedDb from '@visomi-stack/shared-db';
import type { MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import type { AccountCredentials } from './account-credential';
import { financeFailure } from './finance-errors';
import { maxUnlockDuration, vaultCommand } from './vault-protocol';
import { parseDuration } from './vault-cli';
import { VaultAgent } from './vault-agent';
import { RuntimeCustody } from './vault-custody';
import { VaultHttp, VaultHttpError } from './vault-http';
import { VaultLedger } from './vault-ledger';
import * as membership from './vault-membership';
import * as paymentReminders from './vault-payment-reminders';
import type { Enrollment, FileVaultStorage } from './vault-storage';

const readAccounts = { kind: 'finance-read', read: { query: 'accounts' } };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

function setup(household = false, product: sharedDb.VaultProduct = sharedDb.legacyVaultProduct) {
  const origin = 'http://localhost:8080';
  const ownerId = crypto.randomUUID();
  const scope = { product, tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
  const key = { ...sharedDb.vaultLocalKey(scope), generation: 1 };
  const binding = { ownerId, origin, key, deviceId: crypto.randomUUID() };
  const storage = {
    enrollment: { binding } as Enrollment | undefined,
    unit: vi.fn(async () => undefined),
    revoked: false,
    reset: vi.fn(async (revoked: boolean) => {
      storage.revoked = revoked;
      storage.enrollment = undefined;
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
    objectBackup: true,
    phase: 'ready',
    household: household ? true : undefined,
    membership: { ownerId, records: [] },
    devices: [],
  } satisfies membership.Roster;
  const api = {
    origin,
    ownerId,
    csrf: 'synthetic',
    socket: async () => socket,
    roster: async () => roster,
    household: vi.fn(async () => scope),
  };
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

  return { agent, api, cleanup, custody, unlock, invoke, socket, open, installGrants, head, storage };
}

it('reads the Personal ledger for reminders and cancels the request when locked', async () => {
  const { agent, api, cleanup, custody, head, invoke, unlock } = setup();
  const requestStarted = deferred<AbortSignal>();
  const read = vi.spyOn(VaultLedger.prototype, 'read').mockResolvedValue(undefined);
  const request = vi
    .spyOn(paymentReminders, 'requestPaymentReminder')
    .mockImplementation((_api, _custody, _head, signal) =>
      vi.fn(async () => {
        expect(read).toHaveBeenCalledOnce();
        requestStarted.resolve(signal);

        return new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }),
    );
  const command = { kind: 'payment-reminders', command: { action: 'list' } };

  try {
    await expect(invoke(command)).rejects.toThrow('locked');

    expect(read).not.toHaveBeenCalled();

    await unlock();

    const pending = expect(invoke(command)).rejects.toMatchObject({ name: 'AbortError' });
    const signal = await requestStarted.promise;

    expect(request).toHaveBeenCalledExactlyOnceWith(api, custody, head, signal);

    agent.lock();

    await pending;
  } finally {
    cleanup();
  }
});

it.each(['personal', 'household', 'scope'] as const)('shares nothing when %s is unavailable', async (blocked) => {
  const { agent, api, cleanup, storage, unlock } = setup();
  const other = new VaultAgent({} as AccountCredentials, api.origin, storage as unknown as FileVaultStorage, true);
  const save = vi.spyOn(VaultLedger.prototype, 'writeObject');
  const approve = vi.fn();
  const householdAgent = vi.fn(async () => other);
  const share = { movementIds: [crypto.randomUUID()], kind: 'expense' };

  try {
    if (blocked !== 'personal') {
      await unlock();
    }

    if (blocked === 'scope') {
      api.household.mockRejectedValueOnce(new Error('household_scope_required'));
    }

    await expect(
      agent.invoke(
        { kind: 'share-household', share },
        () => undefined,
        async () => undefined,
        new AbortController().signal,
        { householdAgent, approve },
      ),
    ).rejects.toThrow(
      { personal: 'locked', household: 'household_locked', scope: 'household_scope_required' }[blocked],
    );

    expect(householdAgent).toHaveBeenCalledTimes(blocked === 'household' ? 1 : 0);
    expect(approve).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  } finally {
    other.lock();
    cleanup();
  }
});

it('reports revocation when the membership refresh aborts a waiting personal read', async () => {
  const realInstallGrants = membership.installGrants;
  const { agent, cleanup, custody, unlock, invoke, socket, open, installGrants, head, storage } = setup();
  const verificationStarted = deferred<void>();
  const verified = deferred<MembershipHead>();
  const saved = deferred<void>();
  const finishReset = deferred<void>();
  const reset = storage.reset.getMockImplementation()!;

  storage.reset.mockImplementationOnce(async (revoked) => {
    await reset(revoked);

    saved.resolve();

    await finishReset.promise;
  });
  vi.spyOn(sharedDb, 'verifyMembershipLog').mockImplementationOnce(() => {
    verificationStarted.resolve();

    return verified.promise;
  });
  const query = vi.spyOn(VaultLedger.prototype, 'query');
  const change = vi.spyOn(VaultLedger.prototype, 'change');

  try {
    await unlock();

    installGrants.mockImplementationOnce(realInstallGrants);
    socket.emit('vault:changed');

    await vi.advanceTimersByTimeAsync(0);

    await verificationStarted.promise;

    const reconciliation = agent.waitForReconciliation();
    const pending = invoke(readAccounts).catch((error: unknown) => error);

    expect(reconciliation).toBeDefined();

    await expect(invoke({ kind: 'vault-status' })).rejects.toThrow('busy');

    expect(storage.revoked).toBe(false);
    expect(open).toHaveBeenCalledTimes(2);

    verified.resolve(head);

    await saved.promise;

    // The stored flag is already visible while the snapshot update finishes.
    await expect(invoke({ kind: 'vault-status' })).resolves.toEqual({ status: 'revoked' });

    await expect(
      invoke({
        kind: 'finance-write',
        requestId: crypto.randomUUID(),
        operation: { kind: 'add_account', account: { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' } },
      }),
    ).rejects.toThrow('revoked');

    finishReset.resolve();

    await reconciliation;

    expect(storage.reset).toHaveBeenCalledWith(true);
    expect(custody.close).toHaveBeenCalled();
    expect(socket.disconnect).toHaveBeenCalledOnce();
    const error = await pending;

    expect(error).toMatchObject({ message: 'revoked', cause: { name: 'AbortError' } });
    expect(financeFailure(error)).toEqual({
      error: 'revoked',
      message: 'This runtime device was revoked. Run nive join to enroll again.',
    });

    open.mockRejectedValue(new TypeError('fetch failed'));

    await expect(invoke(readAccounts)).rejects.toThrow('revoked');

    await expect(invoke(readAccounts)).rejects.toThrow('revoked');

    expect(open).toHaveBeenCalledTimes(2);
    expect(query).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  } finally {
    verified.resolve(head);
    finishReset.resolve();

    await agent.waitForReconciliation();

    cleanup();
  }
});

it.each([
  ['a user cancellation', new DOMException('Cancelled', 'AbortError'), 'unlocked'],
  ['a lost connection', new TypeError('fetch failed'), 'unlocked'],
  ['an expired sign-in', new Error('login_required'), 'locked'],
])('preserves the failure and vault state after %s before revocation', async (_failure, error, status) => {
  const { cleanup, unlock, invoke, open } = setup();

  vi.spyOn(VaultLedger.prototype, 'counts').mockResolvedValue({ accounts: 0, transactions: 0, budgets: 0 });

  try {
    await unlock();

    open.mockRejectedValueOnce(error);

    await expect(invoke(readAccounts)).rejects.toBe(error);

    await expect(invoke({ kind: 'vault-status' })).resolves.toMatchObject({ status });
  } finally {
    cleanup();
  }
});

it('preserves a plain lock for personal reads', async () => {
  const { cleanup, unlock, invoke } = setup();

  try {
    await unlock();

    await expect(invoke({ kind: 'lock' })).resolves.toEqual({ status: 'locked' });

    await expect(invoke(readAccounts)).rejects.toMatchObject({ code: 'locked' });
  } finally {
    cleanup();
  }
});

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

it.each([
  { product: sharedDb.legacyVaultProduct, marked: false },
  { product: sharedDb.legacyVaultProduct, marked: true },
  { product: sharedDb.niveVaultProduct, marked: true },
])(
  'revokes $product Household enrollment when reconciliation reports loss with marker=$marked',
  async ({ product, marked }) => {
    const { cleanup, unlock, invoke, socket, open, storage } = setup(true, product);

    try {
      await unlock();

      open.mockRejectedValueOnce(new VaultHttpError(403, 'scope_access_denied', marked));
      socket.emit('vault:changed');

      await vi.advanceTimersByTimeAsync(0);

      expect(storage.reset).toHaveBeenCalledWith(true);

      await expect(invoke({ kind: 'vault-status' })).resolves.toEqual({ status: 'revoked' });

      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
    }
  },
);

it('keeps a saved Nive Household enrollment when a rolled-back API cannot read it', async () => {
  const { cleanup, unlock, invoke, socket, open, storage } = setup(true, sharedDb.niveVaultProduct);

  try {
    await unlock();

    const enrollment = storage.enrollment;

    open.mockRejectedValueOnce(new VaultHttpError(403, 'scope_access_denied'));
    socket.emit('vault:changed');

    await vi.advanceTimersByTimeAsync(0);

    expect(storage.reset).not.toHaveBeenCalled();
    expect(storage.enrollment).toBe(enrollment);

    await expect(invoke({ kind: 'vault-status' })).resolves.toEqual({ status: 'locked' });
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

it.each([false, true])(
  'reads space only when status opts in and custody is unlocked (Household=%s)',
  async (household) => {
    const { api, cleanup, custody, unlock, invoke, head, storage } = setup(household);
    const request = vi.fn().mockResolvedValue({ usedBytes: 840, limitBytes: 1000, historyCleanupEnabled: true });

    Object.assign(api, { request });
    Object.assign(storage.enrollment!, { anchor: head.pin });
    vi.mocked(custody.device.sign).mockResolvedValue({} as Awaited<ReturnType<typeof custody.device.sign>>);
    vi.spyOn(VaultLedger.prototype, 'counts').mockResolvedValue({ accounts: 0, transactions: 0, budgets: 0 });
    vi.spyOn(VaultLedger.prototype, 'readHousehold').mockResolvedValue(undefined);

    try {
      await expect(invoke({ kind: 'vault-status', space: 'only' })).resolves.toEqual({ status: 'locked' });

      expect(request).not.toHaveBeenCalled();

      await unlock();

      await expect(invoke({ kind: 'vault-status' })).resolves.toMatchObject({ status: 'unlocked' });

      expect(request).not.toHaveBeenCalled();

      await expect(invoke({ kind: 'vault-status', space: 'only' })).resolves.toMatchObject({
        status: 'unlocked',
        space: { usedBytes: 840, limitBytes: 1000 },
        spaceWarning: expect.stringContaining('84%'),
      });

      expect(request).toHaveBeenCalledOnce();
    } finally {
      cleanup();
    }
  },
);
