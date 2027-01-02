import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { householdBlockEntryLimit } from '@nive/household';
import { vaultLocalKey, type MembershipHead } from '@visomi-stack/shared-db';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';

import { householdFailure } from './finance-errors';
import { parseHouseholdArgs } from './household-cli';
import { runHouseholdImport } from './household-import';
import { expense, file, owner, scopeId, signal, snapshot } from './household-import.fixture';
import * as householdLedger from './household-ledger';
import { householdReply } from './household-protocol';
import { newBinding, RuntimeCustody } from './vault-custody';
import * as vaultEnrollment from './vault-enrollment';
import { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { Roster } from './vault-membership';
import { callVault, startVaultSocket } from './vault-socket';
import { FileVaultStorage } from './vault-storage';

const origin = 'http://localhost:8080';
let directory: string;

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'nive-household-import-ipc-'));

  directory = root;
});

afterEach(async () => {
  vi.restoreAllMocks();

  await rm(directory, { recursive: true, force: true });
});

async function seedHousehold(tenantId: string) {
  const key = { ...vaultLocalKey({ tenantId, scopeId, product: 'nive' }), generation: 1 };
  const api = { ownerId: owner.id, origin, csrf: 'synthetic' } as VaultHttp;
  const binding = newBinding(api, key);
  const anchor = { epoch: 1, checkpoint: 'A'.repeat(43) };
  const storage = await FileVaultStorage.open(directory, scopeId);

  await storage.setEnrollment({ binding, anchor });

  const head: MembershipHead = {
    key,
    ownerId: owner.id,
    pin: anchor,
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const roster = {
    key,
    epoch: 1,
    objectBackup: true,
    phase: 'ready',
    household: true,
    membership: { ownerId: owner.id, records: [] },
    devices: [],
  } satisfies Roster;
  const custody = {
    binding,
    device: { sign: vi.fn().mockRejectedValue(new Error('watch disabled in fixture')) },
    unlockDevice: vi.fn(),
    vault: { state: 'ready', unlock: vi.fn(), writer: { begin: vi.fn() } },
    close: vi.fn(),
  } as unknown as RuntimeCustody;

  vi.spyOn(VaultHttp, 'open').mockResolvedValue(api);
  vi.spyOn(RuntimeCustody, 'open').mockResolvedValue(custody);
  vi.spyOn(vaultEnrollment, 'finishVaultEnrollment').mockResolvedValue({ head, records: [], roster });
  vi.spyOn(VaultLedger.prototype, 'readHousehold').mockResolvedValue(undefined);
}

const connectionIdleMs = 500;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });

  return { promise, resolve, reject };
}

async function openReviewSocket(idleMs = connectionIdleMs) {
  const current = snapshot();
  const ended = deferred<void>();
  const regularReviewAborted = deferred<void>();
  const importCommand = {
    kind: 'household',
    scopeId,
    command: { kind: 'household-import', ...file(expense()) },
  } as const;

  await seedHousehold(current.tenantId);

  // Supply a synthetic ledger through the real dispatcher, reservation, lock and IPC.
  vi.spyOn(householdLedger, 'runHouseholdLedger').mockImplementation(async (command, _load, lifetime, approve) => {
    if (command.kind === 'household-import') {
      try {
        const result = await runHouseholdImport(command, async () => current, lifetime, approve);

        return result;
      } finally {
        ended.resolve();
      }
    }

    lifetime.addEventListener('abort', () => regularReviewAborted.resolve(), { once: true });

    await approve?.('a'.repeat(64), lifetime, { scopeId, revision: 1, lines: ['Synthetic edit'] });

    return householdReply.parse({ status: 'applied', data: { entryIds: [] } });
  });

  const stop = await startVaultSocket(directory, origin, undefined, idleMs);

  onTestFinished(stop);

  await expect(
    callVault(
      directory,
      { kind: 'household', scopeId, command: { kind: 'unlock', pin: '024681', milliseconds: 60_000 } },
      signal,
    ),
  ).resolves.toMatchObject({ status: 'unlocked' });

  return { current, ended, regularReviewAborted, importCommand, stop };
}

it('sends a full-width import and review over chunked IPC', async () => {
  const description = '\u0001'.repeat(140);
  const rows = Array.from({ length: householdBlockEntryLimit }, () => {
    const row = expense();

    return { ...row, value: { ...row.value, description } };
  });

  const path = join(directory, 'entries.json');

  await writeFile(path, JSON.stringify({ scopeId, rows }));

  const { command } = await parseHouseholdArgs(['import', '--file', path]);
  const { current, stop } = await openReviewSocket(30_000);
  const approve = vi.fn<NonNullable<Parameters<typeof callVault>[3]>>(async (notice) => {
    expect(current.save).not.toHaveBeenCalled();
    expect(notice).toHaveProperty('householdReview.lines.length', rows.length);

    return 'approvalDigest' in notice ? notice.approvalDigest : undefined;
  });

  try {
    await expect(callVault(directory, command, signal, approve)).resolves.toMatchObject({
      status: 'imported',
      data: {
        added: rows.length,
        skipped: 0,
        capacity: [{ kind: 'combined', used: rows.length, limit: rows.length, remaining: 0 }],
      },
    });

    expect(approve).toHaveBeenCalledOnce();
    expect(current.save).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
}, 30_000);

it('keeps the import review open past the normal connection timeout', async () => {
  const { current, importCommand, stop } = await openReviewSocket();
  const request = callVault(directory, importCommand, signal, async (notice, reviewSignal) => {
    await setTimeout(connectionIdleMs * 2, undefined, { signal: reviewSignal });

    return 'approvalDigest' in notice ? notice.approvalDigest : undefined;
  });

  try {
    await expect(request).resolves.toMatchObject({ status: 'imported' });

    expect(current.save).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it('restores the connection timeout after the import approval', async () => {
  const { current, ended, importCommand, stop } = await openReviewSocket();
  const finishSave = deferred<void>();

  current.save.mockImplementation(async () => finishSave.promise);
  const request = callVault(directory, importCommand, signal, async (notice) =>
    'approvalDigest' in notice ? notice.approvalDigest : undefined,
  );

  try {
    await expect(request).rejects.toThrow('unavailable');

    expect(current.save).toHaveBeenCalledOnce();
  } finally {
    finishSave.resolve();
    stop();

    await ended.promise;
  }
});

it('interrupts the open prompt when the Household locks and saves nothing', async () => {
  const { current, ended, importCommand, stop } = await openReviewSocket();
  const ready = deferred<void>();
  const promptClosed = deferred<void>();
  const request = callVault(directory, importCommand, signal, async (_notice, reviewSignal) => {
    const prompt = new Promise<never>((_resolve, reject) => {
      reviewSignal.addEventListener(
        'abort',
        () => {
          promptClosed.resolve();
          reject(reviewSignal.reason);
        },
        { once: true },
      );
    });

    ready.resolve();

    return prompt;
  });
  const outcome = expect(request).rejects.toThrow('household_import_locked');

  try {
    await ready.promise;

    await expect(
      callVault(directory, { kind: 'household', scopeId, command: { kind: 'lock' } }, signal),
    ).resolves.toEqual({ status: 'locked' });

    await outcome;

    await promptClosed.promise;

    await ended.promise;

    expect(householdFailure(new Error('household_import_locked')).message).toContain(
      'unlock it and run the same command again',
    );
    expect(current.save).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('releases the import operation when the terminal closes', async () => {
  const { current, ended, importCommand, stop } = await openReviewSocket();
  const ready = deferred<void>();
  const prompt = deferred<string>();
  const request = callVault(directory, importCommand, signal, async () => {
    ready.resolve();

    return prompt.promise;
  });
  const outcome = expect(request).rejects.toThrow('synthetic_terminal_closed');

  try {
    await ready.promise;

    prompt.reject(new Error('synthetic_terminal_closed'));

    await outcome;

    await ended.promise;

    expect(current.save).not.toHaveBeenCalled();

    await expect(callVault(directory, importCommand, signal, async () => undefined)).resolves.toEqual({
      status: 'declined',
    });
  } finally {
    stop();
  }
});

it('keeps the normal idle timeout for an ordinary Household review', async () => {
  const { regularReviewAborted, stop } = await openReviewSocket();
  const answer = deferred<string>();
  const request = callVault(
    directory,
    {
      kind: 'household',
      scopeId,
      command: { kind: 'household-write', operations: [{ kind: 'void-expense', id: expense().value.id }] },
    },
    signal,
    async () => answer.promise,
  );
  const outcome = expect(request).rejects.toThrow('unavailable');

  try {
    await regularReviewAborted.promise;

    answer.resolve('a'.repeat(64));

    await outcome;
  } finally {
    stop();
  }
});
