import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createHouseholdLedger,
  householdBlockEntryLimit,
  householdLedgerObjectId,
  type HouseholdLedger,
} from '@nive/household';
import {
  syncCheckpointMessage,
  syncReadSchema,
  syncBatchSchema,
  syncWriteMembers,
  vaultLocalKey,
  type MembershipHead,
  type SyncEvent,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs } from './household-cli';
import { loadHousehold, runHouseholdLedger, writeHousehold } from './household-ledger';
import type { HouseholdImportRow } from './household-protocol';
import { RuntimeCustody, newBinding } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import type { Roster } from './vault-membership';
import { FileVaultStorage } from './vault-storage';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const target = { product: 'synthetic-example' as const, tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
const expense = { amountMinor: '850', payerId: owner.id, description: 'Synthetic expense' };
const signal = new AbortController().signal;

type WriterFixture = {
  directory: string;
  head: MembershipHead;
  open: (roster?: Pick<Roster, 'householdAccounts'>) => VaultLedger;
  load: (roster?: Pick<Roster, 'householdAccounts'>) => ReturnType<typeof loadHousehold>;
  attempts: PendingWrite[];
  requests: { kind: 'push' | 'pull' | 'participants'; bytes: number }[];
  failNext: (failure: 'before' | 'after' | 'index') => void;
  pending: () => Promise<PendingWrite | undefined>;
};

async function withHouseholdWriter(run: (fixture: WriterFixture) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'nive-household-block-outbox-'));
  const head: MembershipHead = {
    ownerId: owner.id,
    key: { ...vaultLocalKey(target), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const events: SyncEvent[] = [];
  const attempts: PendingWrite[] = [];
  const requests: WriterFixture['requests'] = [];
  let fail: Parameters<WriterFixture['failNext']>[0] | undefined;
  const latest = () => ({ cursor: events.length, checkpoint: events.at(-1)?.checkpoint ?? null });
  const api = {
    ownerId: owner.id,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      const bytes = Buffer.byteLength(JSON.stringify(body));

      if (path.endsWith('/participants')) {
        requests.push({ kind: 'participants', bytes });

        return [];
      }

      if (path.endsWith('/sync/pull')) {
        requests.push({ kind: 'pull', bytes });
        const { head: previous } = syncReadSchema.parse(body);

        return {
          protocol: 2,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: latest(),
          events: events.slice(previous.cursor),
        };
      }

      expect(path).toMatch(/\/sync\/push$/);
      requests.push({ kind: 'push', bytes });
      const { protocols: _protocols, ...payload } = body as Record<string, unknown>;
      const write = syncBatchSchema.parse(payload);

      if (!('writes' in write) || !write.householdBlocks || !write.authorization) {
        throw new Error('Expected a signed Household batch');
      }

      attempts.push({ ...write, authorization: write.authorization });
      const publishesIndex = write.writes.some(({ envelope }) => envelope.context.objectId === householdLedgerObjectId);
      const failure = fail === 'index' && !publishesIndex ? undefined : fail;

      if (failure) {
        fail = undefined;
      }

      if (failure === 'before') {
        throw new Error('synthetic interruption');
      }

      expect(write.head).toEqual(latest());

      for (const { envelope } of write.writes) {
        const { cursor, checkpoint: previousCheckpoint } = latest();
        const checkpoint = createHash('sha256')
          .update(syncCheckpointMessage(cursor + 1, previousCheckpoint, envelope))
          .digest('base64url');

        events.push({ cursor: cursor + 1, checkpoint, previousCheckpoint, envelope });
      }

      if (failure === 'after' || failure === 'index') {
        throw new Error('synthetic interruption');
      }

      return { protocol: 2, ...latest() };
    },
  } as unknown as VaultHttp;

  try {
    const storage = await FileVaultStorage.open(directory, target.scopeId);
    const binding = newBinding(api, head.key);
    const custody = await RuntimeCustody.open(storage, binding, new TextEncoder().encode('024681'), signal);

    try {
      await custody.device.unlock(true);

      await custody.vault.initialize(binding);

      await storage.setEnrollment({ binding, anchor: head.pin });

      const open = (roster?: Pick<Roster, 'householdAccounts'>) => {
        const membership = { head, records: [], roster: { householdBlocks: true, ...roster } };

        return new VaultLedger(storage, custody, membership, api, signal);
      };
      const id = replicaId(binding.ownerId, head.key, head.key.scope);

      await run({
        directory,
        head,
        open,
        attempts,
        requests,
        load: (roster) => loadHousehold(open(roster), { head, roster }, api, custody, signal),
        failNext: (failure) => {
          fail = failure;
        },
        pending: () => storage.pending(id),
      });
    } finally {
      custody.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it('checks the fresh roster after approval and before retrying a first-account publish', async () => {
  await withHouseholdWriter(async ({ head, open, load, attempts, failNext, pending }) => {
    const initial = open();

    await initial.sync();

    await initial.writeObject(head, createHouseholdLedger('MXN', owner), 0);

    const date = '2026-12-21';
    const account = { id: crypto.randomUUID(), name: 'Joint cash', openingDate: date, openingMinor: '1000' };
    const paid = { ...expense, id: crypto.randomUUID(), date, accountId: account.id };
    const operations = [
      { kind: 'add-account', value: account },
      { kind: 'add-expense', value: paid },
    ] as const;
    let roster: Pick<Roster, 'householdAccounts'> = { householdAccounts: true };
    const current = () => load(roster);
    const initialWrites = attempts.length;

    await expect(
      writeHousehold(current, [...operations], signal, async (digest) => {
        roster = {};

        return digest;
      }),
    ).rejects.toThrow('household_accounts_disabled');

    const blocked = await current();

    expect(attempts).toHaveLength(initialWrites);
    expect(blocked.ledger).not.toHaveProperty('accounts');

    const approve = vi.fn(async (digest: string) => digest);

    roster = { householdAccounts: true };
    failNext('before');

    await expect(writeHousehold(current, [...operations], signal, approve)).rejects.toThrow('synthetic interruption');

    const interrupted = attempts.at(-1);

    roster = {};

    await expect(writeHousehold(current, [...operations], signal, approve)).rejects.toThrow(
      'household_accounts_disabled',
    );

    expect(attempts).toHaveLength(initialWrites + 1);

    await expect(pending()).resolves.toEqual(interrupted);

    roster = { householdAccounts: true };

    await expect(writeHousehold(current, [...operations], signal, approve)).resolves.toMatchObject({
      status: 'applied',
      data: { entryIds: [account.id, paid.id] },
    });

    expect(attempts.slice(initialWrites)).toEqual([interrupted, interrupted]);
    expect(approve).toHaveBeenCalledTimes(2);

    await expect(pending()).resolves.toBeUndefined();

    await expect(current()).resolves.toMatchObject({
      revision: 2,
      ledger: { accounts: [{ ...account, archived: false }], expenses: [paid] },
    });
  });
}, 30_000);

it('resumes staged Household creation through each interrupted push and verifies a lost index receipt', async () => {
  const original = createHouseholdLedger('MXN', owner);
  const desired: HouseholdLedger = {
    ...original,
    expenses: Array.from({ length: 80 }, (_, month) => ({
      ...expense,
      id: crypto.randomUUID(),
      date: new Date(Date.UTC(2020, month, 15)).toISOString().slice(0, 10),
    })),
  };

  await withHouseholdWriter(async ({ head, open, attempts, failNext, pending }) => {
    const ledger = open();

    await ledger.sync();

    failNext('before');

    await expect(ledger.writeObject(head, desired, 0)).rejects.toThrow('synthetic interruption');

    await expect(ledger.readHousehold()).resolves.toBeUndefined();

    expect(attempts[1]).toEqual(attempts[0]);

    failNext('after');
    const resumed = open();

    await resumed.sync();

    await expect(resumed.writeObject(head, desired, 0)).rejects.toThrow('synthetic interruption');

    await expect(resumed.readHousehold()).resolves.toBeUndefined();

    failNext('after');
    const publish = open();

    await publish.sync();

    await expect(publish.writeObject(head, desired, 0)).rejects.toThrow('synthetic interruption');

    const restored = await open().readHousehold();

    expect(restored?.value).toEqual({ ...desired, version: 3 });
    expect(attempts).toHaveLength(4);
    expect(syncWriteMembers(attempts[3]).map(({ envelope }) => envelope.context.objectId)).toEqual([
      householdLedgerObjectId,
    ]);

    await expect(pending()).resolves.toBeUndefined();
  });
}, 30_000);

function importRows(count: number, months: number): HouseholdImportRow[] {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(Date.UTC(2024, index % months, 1 + (index % 28))).toISOString().slice(0, 10);
    const value = { id: crypto.randomUUID(), date, amountMinor: String(100 + index) };

    return index % 5 === 0
      ? {
          kind: 'add-contribution',
          currency: 'MXN',
          value: { ...value, memberId: owner.id, note: 'Synthetic contribution' },
        }
      : {
          kind: 'add-expense',
          currency: 'MXN',
          value: { ...value, payerId: owner.id, description: 'Synthetic expense' },
        };
  });
}

async function readImport(directory: string, rows: HouseholdImportRow[]) {
  const source = JSON.stringify({ scopeId: target.scopeId, rows });
  const path = join(directory, 'entries.json');

  await writeFile(path, source);

  const {
    command: { command },
  } = await parseHouseholdArgs(['import', '--file', path]);

  if (command.kind !== 'household-import') {
    throw new Error('Expected an import');
  }

  return { command, inputBytes: Buffer.byteLength(source) };
}

it('imports one file at the block-format limit, saves again and skips identical rows', async () => {
  await withHouseholdWriter(async ({ head, open, load, directory, requests }) => {
    const initial = open();

    await initial.sync();

    await initial.writeObject(head, createHouseholdLedger('MXN', owner, 'Synthetic Household'), 0);

    requests.length = 0;

    const started = performance.now();
    const { command, inputBytes } = await readImport(directory, importRows(householdBlockEntryLimit, 24));
    const approve = vi.fn(async (digest: string) => digest);

    await expect(runHouseholdLedger(command, load, signal, approve)).resolves.toEqual({
      status: 'imported',
      data: {
        added: householdBlockEntryLimit,
        skipped: 0,
        capacity: [{ kind: 'combined', used: householdBlockEntryLimit, limit: householdBlockEntryLimit, remaining: 0 }],
      },
    });

    const elapsedMs = Math.round(performance.now() - started);
    const peakRssKiB = process.resourceUsage().maxRSS;
    const heapUsedBytes = process.memoryUsage().heapUsed;
    const pushes = requests.filter(({ kind }) => kind === 'push');
    const pushBytes = pushes.reduce((sum, { bytes }) => sum + bytes, 0);
    const requestBytes = requests.reduce((sum, { bytes }) => sum + bytes, 0);
    const pullCount = requests.filter(({ kind }) => kind === 'pull').length;
    const participantCount = requests.filter(({ kind }) => kind === 'participants').length;

    // The fixture replaces the agent's roster fetch with its steady-state capability.
    const requestsWithRosters = requests.length + participantCount;

    expect(requestsWithRosters).toBeLessThan(60);
    expect(approve).toHaveBeenCalledOnce();

    const saved = await load();

    expect(saved.revision).toBe(2);
    expect(saved.ledger.expenses.map(({ id }) => id)).toEqual(
      command.rows.filter(({ kind }) => kind === 'add-expense').map(({ value }) => value.id),
    );
    expect(saved.ledger.contributions.map(({ id }) => id)).toEqual(
      command.rows.filter(({ kind }) => kind === 'add-contribution').map(({ value }) => value.id),
    );

    await saved.save({ ...saved.ledger, name: 'Synthetic renamed Household' });

    const afterRename = await load();

    expect(afterRename.revision).toBe(3);
    expect(afterRename.ledger.name).toBe('Synthetic renamed Household');

    const pushesAfterRename = requests.filter(({ kind }) => kind === 'push');

    await expect(runHouseholdLedger(command, load, signal, approve)).resolves.toMatchObject({
      data: { added: 0, skipped: householdBlockEntryLimit },
    });

    await expect(
      runHouseholdLedger({ ...command, rows: importRows(1, 24) }, load, signal, approve),
    ).rejects.toMatchObject({
      capacity: [{ kind: 'combined', remaining: 0 }],
    });

    expect(approve).toHaveBeenCalledOnce();
    expect(requests.filter(({ kind }) => kind === 'push')).toEqual(pushesAfterRename);

    if (process.env['MEASURE_HOUSEHOLD_IMPORT'] === '1') {
      process.stdout.write(
        `Synthetic import benchmark ${JSON.stringify({
          inputBytes,
          pushBytes,
          requestBytes,
          elapsedMs,
          peakRssKiB,
          heapUsedBytes,
          pushes: pushes.length,
          pulls: pullCount,
          participants: participantCount,
          requestsWithRosters,
        })}\n`,
      );
    }
  });
}, 120_000);

it('resumes the same file after an interrupted stage and an accepted index with a lost response', async () => {
  await withHouseholdWriter(async ({ directory, head, open, load, pending, attempts, failNext }) => {
    const initial = open();

    await initial.sync();

    await initial.writeObject(head, createHouseholdLedger('MXN', owner), 0);

    const { command } = await readImport(directory, importRows(80, 80));
    const approve = vi.fn(async (digest: string) => digest);
    const run = () => runHouseholdLedger(command, load, signal, approve);

    failNext('before');

    await expect(run()).rejects.toThrow('synthetic interruption');

    await expect(pending()).resolves.toEqual(attempts[1]);

    await expect(load()).resolves.toMatchObject({ revision: 1, ledger: { expenses: [], contributions: [] } });

    expect(attempts[2]).toEqual(attempts[1]);

    failNext('index');

    await expect(run()).rejects.toThrow('synthetic interruption');

    const beforeReplay = attempts.length;

    await expect(run()).resolves.toEqual({ status: 'imported', data: { added: 0, skipped: 80 } });

    expect(attempts).toHaveLength(beforeReplay);
    expect(approve).toHaveBeenCalledTimes(2);
    const { ledger, revision } = await load();

    expect(revision).toBe(2);
    expect(new Set([...ledger.expenses, ...ledger.contributions].map(({ id }) => id))).toEqual(
      new Set(command.rows.map(({ value }) => value.id)),
    );

    await expect(pending()).resolves.toBeUndefined();
  });
}, 30_000);
