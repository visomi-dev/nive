import { EventEmitter } from 'node:events';

import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import type { AccountCredentials } from './account-credential';
import { VaultAgent } from './vault-agent';
import { RuntimeCustody } from './vault-custody';
import { VaultHttp } from './vault-http';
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

it('bootstraps after a vault hint refreshes grants while keeping user commands exclusive', async () => {
  const origin = 'http://localhost:8080';
  const ownerId = crypto.randomUUID();
  const key = { ...vaultLocalKey({ tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() }), generation: 1 };
  const binding = { ownerId, origin, key, deviceId: crypto.randomUUID() };
  const enrollment = { binding } as Enrollment;
  const storage = { enrollment } as FileVaultStorage;
  const custody = {
    binding,
    device: { unlock: vi.fn(), sign: vi.fn() },
    vault: { unlock: vi.fn(), state: 'ready' },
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
  const refreshStarted = deferred<void>();
  const refresh = deferred<MembershipHead>();

  vi.spyOn(VaultHttp, 'open').mockResolvedValue(api as unknown as VaultHttp);
  vi.spyOn(RuntimeCustody, 'open').mockResolvedValue(custody);
  vi.spyOn(membership, 'initialRoster').mockResolvedValue(roster);
  const installGrants = vi.spyOn(membership, 'installGrants').mockResolvedValue(head);
  const bootstrap = vi.spyOn(VaultLedger.prototype, 'bootstrap').mockResolvedValue('applied');
  const agent = new VaultAgent({} as AccountCredentials, origin, storage);
  const signal = new AbortController().signal;
  const invoke = (command: unknown) =>
    agent.invoke(
      command,
      () => undefined,
      async () => undefined,
      signal,
      { approve: async (digest) => digest },
    );

  vi.useFakeTimers();

  try {
    await expect(invoke({ kind: 'unlock', pin: '024681', milliseconds: 60_000 })).resolves.toEqual({
      status: 'unlocked',
    });

    await watching.promise;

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

    refresh.resolve(head);

    await expect(result).resolves.toEqual({ status: 'applied' });

    expect(bootstrap).toHaveBeenCalledOnce();
  } finally {
    agent.lock();
    refresh.resolve(head);
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});
