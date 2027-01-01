import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  changeHouseholdLedger,
  createHouseholdLedger,
  householdLedgerObjectId,
  mergeHouseholdParticipants,
  splitHouseholdLedger,
  type HouseholdLedger,
} from '@nive/household';
import {
  syncCheckpointMessage,
  syncReadSchema,
  syncBatchSchema,
  vaultLocalKey,
  type MembershipHead,
  type SyncEvent,
  type DataEnvelope,
} from '@visomi-stack/shared-db';
import { replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs } from './household-cli';
import { loadHousehold, queryHousehold, writeHousehold } from './household-ledger';
import type { HouseholdOperation } from './household-protocol';
import { RuntimeCustody, newBinding } from './vault-custody';
import type { VaultHttp } from './vault-http';
import { VaultLedger } from './vault-ledger';
import { FileVaultStorage } from './vault-storage';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const member = { id: crypto.randomUUID(), name: 'Synthetic new participant' };
const former = { id: crypto.randomUUID(), name: 'Synthetic former participant' };
const target = { product: 'synthetic-example' as const, tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
const expense = {
  id: crypto.randomUUID(),
  date: '2026-12-19',
  amountMinor: '850',
  payerId: owner.id,
  description: 'Synthetic books',
};
const contribution = { id: crypto.randomUUID(), date: '2026-11-22', amountMinor: '1050', memberId: former.id };
const recurring = {
  id: crypto.randomUUID(),
  description: 'Synthetic rent',
  amountMinor: '750',
  payerId: owner.id,
  dayOfMonth: 11,
};
const signal = new AbortController().signal;
const today = '2026-12-21';

function exampleLedger() {
  let ledger: HouseholdLedger = createHouseholdLedger('MXN', owner);

  ledger = {
    ...ledger,
    version: 2,
    inviteLabels: { [member.id]: { name: member.name } },
    members: [...ledger.members, former, { id: crypto.randomUUID(), name: 'Synthetic unused former participant' }],
  };
  ledger = changeHouseholdLedger(ledger, { kind: 'add-expense', value: expense });
  ledger = changeHouseholdLedger(ledger, { kind: 'add-contribution', value: contribution });

  return changeHouseholdLedger(ledger, { kind: 'add-recurring', value: recurring });
}

function exampleSnapshot() {
  return {
    ...target,
    revision: 7,
    generation: 1,
    epoch: 1,
    ledger: mergeHouseholdParticipants(exampleLedger(), [member]),
    active: new Set([owner.id, member.id]),
    save: vi.fn<(ledger: HouseholdLedger) => Promise<void>>().mockResolvedValue(undefined),
  };
}

it('parses the CLI commands and preserves stable IDs and exact minor units', async () => {
  const newId = () => expense.id;

  await expect(
    parseHouseholdArgs(['month', '--month', '2026-12', '--scope', target.scopeId, '--json']),
  ).resolves.toEqual({
    json: true,
    command: {
      kind: 'household',
      scopeId: target.scopeId,
      command: { kind: 'household-read', read: { query: 'month', month: '2026-12' } },
    },
  });

  const args = [
    'expense',
    'add',
    '--date',
    expense.date,
    '--amount-minor',
    expense.amountMinor,
    '--payer',
    owner.id,
    '--description',
    expense.description,
  ];

  await expect(parseHouseholdArgs(args, newId)).resolves.toMatchObject({
    command: { command: { kind: 'household-write', operations: [{ kind: 'add-expense', value: expense }] } },
  });

  await expect(parseHouseholdArgs(['expense', 'edit', '--id', expense.id])).rejects.toMatchObject({ field: 'changes' });

  await expect(parseHouseholdArgs(['expense', 'void', '--id', expense.id, '--approve'])).rejects.toMatchObject({
    field: 'arguments',
  });
});

it('reads active and historical participants, monthly totals and due recurring dates', () => {
  const snapshot = exampleSnapshot();

  expect(queryHousehold(snapshot, { query: 'month', month: '2026-11' })).toMatchObject({
    data: {
      expenses: [],
      contributions: [contribution],
      totals: {
        contributedMinor: '1050',
        spentMinor: '0',
        members: [
          { ...owner, active: true },
          { id: member.id, name: member.name, active: true },
          { ...former, active: false, contributedMinor: '1050' },
        ],
      },
    },
  });
  expect(queryHousehold(snapshot, { query: 'recurring-list' })).toMatchObject({
    data: { recurring: [{ ...recurring, active: true }] },
  });
  expect(queryHousehold(snapshot, { query: 'recurring-due', month: '2026-12' })).toMatchObject({
    data: { recurring: [{ ...recurring, date: '2026-12-11' }] },
  });
});

const newExpense = {
  kind: 'add-expense',
  value: { ...expense, id: crypto.randomUUID(), payerId: member.id, date: '2025-10-01' },
} as const;
const newContribution = {
  kind: 'add-contribution',
  value: { ...contribution, id: crypto.randomUUID(), memberId: member.id },
} as const;
const editExpense = {
  kind: 'edit-expense',
  id: expense.id,
  changes: { description: 'Synthetic edited books' },
} as const;
const editContribution = { kind: 'edit-contribution', id: contribution.id, changes: { amountMinor: '1200' } } as const;
const voidExpense = { kind: 'void-expense', id: expense.id } as const;
const voidContribution = { kind: 'void-contribution', id: contribution.id } as const;
const post = {
  kind: 'post-recurring',
  recurringId: recurring.id,
  month: '2026-12',
  expenseId: crypto.randomUUID(),
} as const;

it.each<{ title: string; operations: HouseholdOperation[]; reviewed: boolean; date?: string }>([
  { title: 'add an expense', operations: [newExpense], reviewed: false },
  { title: 'add a contribution', operations: [newContribution], reviewed: false },
  { title: 'edit this month', operations: [editExpense], reviewed: false },
  { title: 'edit the previous month', operations: [editContribution], reviewed: false },
  { title: 'edit across a year boundary', operations: [editExpense], reviewed: false, date: '2027-01-01' },
  { title: 'edit older history', operations: [editContribution], reviewed: true, date: '2027-01-01' },
  {
    title: 'move an expense into older history',
    operations: [{ ...editExpense, changes: { date: '2026-09-08' } }],
    reviewed: true,
  },
  { title: 'void an expense', operations: [voidExpense], reviewed: true },
  { title: 'void a contribution', operations: [voidContribution], reviewed: true },
  { title: 'post a recurring expense', operations: [post], reviewed: true },
  { title: 'apply several daily operations', operations: [newExpense, newContribution], reviewed: true },
])('classifies approval when asked to $title', async ({ operations, reviewed, date }) => {
  const snapshot = exampleSnapshot();
  const load = vi.fn(async () => snapshot);
  const approve = vi.fn(async (digest: string) => digest);

  await expect(writeHousehold(load, operations, signal, approve, { today: date ?? today })).resolves.toMatchObject({
    status: 'applied',
  });

  expect(approve).toHaveBeenCalledTimes(reviewed ? 1 : 0);
  expect(load).toHaveBeenCalledTimes(reviewed ? 2 : 1);
  expect(snapshot.save).toHaveBeenCalledOnce();
});

it('does not write a declined plan, reuse a digest or apply against a newer Household revision', async () => {
  const snapshot = exampleSnapshot();
  const load = vi.fn(async () => snapshot);
  const stale = { ...snapshot, revision: snapshot.revision + 1 };

  await expect(writeHousehold(load, [voidExpense], signal, async () => undefined, { today })).resolves.toEqual({
    status: 'declined',
  });

  expect(load).toHaveBeenCalledOnce();

  await expect(writeHousehold(load, [voidExpense], signal, async () => 'a'.repeat(64), { today })).rejects.toThrow(
    'plan_changed',
  );

  let displayed: unknown;

  await expect(
    writeHousehold(
      load,
      [voidExpense],
      signal,
      async (digest, _signal, review) => {
        displayed = review;
        load.mockResolvedValueOnce(stale);

        return digest;
      },
      { today },
    ),
  ).rejects.toThrow('plan_changed');

  expect(displayed).toMatchObject({
    scopeId: target.scopeId,
    revision: snapshot.revision,
    lines: [expect.stringContaining(expense.description)],
  });
  expect(snapshot.save).not.toHaveBeenCalled();
});

it('does not add a second copy when an expense add is retried with the same ID', async () => {
  const snapshot = exampleSnapshot();
  const load = async () => snapshot;
  const operation = { kind: 'add-expense', value: expense } as const;

  await expect(writeHousehold(load, [operation], signal)).resolves.toMatchObject({
    status: 'applied',
    data: { entryIds: [expense.id] },
  });

  await expect(
    writeHousehold(load, [{ ...operation, value: { ...expense, amountMinor: '10000' } }], signal),
  ).rejects.toThrow('household_entry_conflict');

  expect(snapshot.save).not.toHaveBeenCalled();
});

// Argon2id derivation is CPU-bound and can be slow on shared CI runners.
it('retries exact v2 writes and atomically opens a read-only Household index', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nive-household-outbox-'));
  const head: MembershipHead = {
    ownerId: owner.id,
    key: { ...vaultLocalKey(target), generation: 1 },
    pin: { epoch: 1, checkpoint: 'A'.repeat(43) },
    members: new Map(),
    previouslyEnrolled: new Set(),
    rotating: false,
  };
  const events: SyncEvent[] = [];
  const pushes: PendingWrite[] = [];
  let dropNextPush = false;
  const append = (envelope: DataEnvelope) => {
    const cursor = events.length + 1;
    const previousCheckpoint = events.at(-1)?.checkpoint ?? null;
    const checkpoint = createHash('sha256')
      .update(syncCheckpointMessage(cursor, previousCheckpoint, envelope))
      .digest('base64url');

    events.push({ cursor, checkpoint, previousCheckpoint, envelope });

    return { cursor, checkpoint };
  };
  const api = {
    ownerId: owner.id,
    origin: 'http://localhost:8080',
    csrf: 'synthetic-csrf',
    async request(path: string, _signal: AbortSignal, body: unknown) {
      if (path.endsWith('/participants')) {
        return [{ id: member.id, label: null }];
      }

      if (path.endsWith('/sync/pull')) {
        const { head: previous } = syncReadSchema.parse(body);
        const last = events.at(-1);

        return {
          protocol: 2,
          generation: 1,
          epoch: 1,
          phase: 'ready',
          writerAccepted: events.length,
          more: false,
          head: { cursor: last?.cursor ?? 0, checkpoint: last?.checkpoint ?? null },
          events: events.slice(previous.cursor),
        };
      }

      expect(path).toMatch(/\/sync\/push$/);
      const { protocols: _protocols, ...payload } = body as Record<string, unknown>;
      const write = syncBatchSchema.parse(payload);

      pushes.push(write);

      if (dropNextPush) {
        dropNextPush = false;

        throw new Error('unavailable');
      }

      expect(write.writes[0].expectedRevision).toEqual(events.length);
      expect(write.writes[0].envelope.context.objectId).toBe(householdLedgerObjectId);

      const receipt = append(write.writes[0].envelope);

      return { protocol: 2, ...receipt };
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

      const replica = () => new VaultLedger(storage, custody, { head, records: [] }, api, signal);
      const load = () => loadHousehold(replica(), { head }, api, custody, signal);
      const approve = vi.fn(async (digest: string) => digest);

      const initial = replica();

      await initial.sync();

      const original = exampleLedger();

      await initial.writeObject(head, original, 0);

      const first = pushes[0];

      const [{ envelope }] = first.writes;
      const encoded = await custody.vault.decrypt(envelope.context, envelope);

      expect(first.writes).toHaveLength(1);
      expect(original.version).toBe(2);
      expect(new TextDecoder().decode(encoded)).toBe(JSON.stringify(original));
      encoded.fill(0);

      dropNextPush = true;

      await expect(writeHousehold(load, [post], signal, approve, { today })).rejects.toThrow('unavailable');

      const replicaKey = replicaId(binding.ownerId, head.key, head.key.scope);

      await expect(storage.pending(replicaKey)).resolves.toEqual(pushes[1]);

      await expect(writeHousehold(load, [post], signal, approve, { today })).rejects.toThrow(
        'household_recurring_posted',
      );

      await expect(
        writeHousehold(load, [{ ...post, expenseId: crypto.randomUUID() }], signal, approve, { today }),
      ).rejects.toThrow('household_recurring_posted');

      expect(pushes).toHaveLength(3);
      expect(pushes[1]).toEqual(pushes[2]);
      expect(approve).toHaveBeenCalledOnce();

      await expect(storage.pending(replicaKey)).resolves.toBeUndefined();

      const saved = pushes[2].writes[0].envelope;
      const plaintext = await custody.vault.decrypt(saved.context, saved);
      const legacyUpdate = changeHouseholdLedger(mergeHouseholdParticipants(original, [member]), post);

      expect(new TextDecoder().decode(plaintext)).toBe(JSON.stringify(legacyUpdate));
      expect(legacyUpdate).not.toHaveProperty('accounts');
      plaintext.fill(0);

      const { ledger } = await load();

      expect(ledger.expenses).toContainEqual(expect.objectContaining({ id: post.expenseId, date: '2026-12-11' }));

      // Synthetic stream events exercise the reader without going through a v3 writer.
      const seal = (objectId: string, revision: number, text: string) =>
        custody.vault.encrypt(
          {
            key: head.key,
            target: head.key.scope,
            objectId,
            schemaVersion: 1,
            revision,
            kind: 'record',
            previousCheckpoint: events.at(-1)?.checkpoint ?? null,
          },
          new TextEncoder().encode(text),
        );
      const { index, units } = splitHouseholdLedger(ledger, () => crypto.randomUUID());
      const legacyPin = await storage.pin(replicaKey);
      const legacyRoot = await storage.unit(replicaKey, householdLedgerObjectId);

      const nextRoot = await seal(householdLedgerObjectId, 3, JSON.stringify(index));

      append(nextRoot);

      for (const { objectId, revision, text } of units) {
        const block = await seal(objectId, revision, text);

        append(block);
      }

      // Expose the new root without its blocks to simulate an incomplete stream.
      const delayed = events.splice(legacyPin.cursor + 1);

      await expect(replica().readObject()).rejects.toThrow('household_ledger_unreadable');

      await expect(storage.pin(replicaKey)).resolves.toEqual(legacyPin);

      await expect(storage.unit(replicaKey, householdLedgerObjectId)).resolves.toEqual(legacyRoot);

      events.push(...delayed);

      const reader = replica();

      await expect(reader.readObject()).resolves.toMatchObject({ value: { version: 3 } });

      const opened = await load();

      expect(opened.ledger.expenses).toEqual(ledger.expenses);
      expect(opened.ledger.contributions).toEqual(ledger.contributions);

      await expect(reader.writeObject(head, original)).rejects.toThrow('household_read_only');

      await expect(
        reader.writeObjects(head, [
          {
            objectId: householdLedgerObjectId,
            text: JSON.stringify(original),
          },
        ]),
      ).rejects.toThrow('household_read_only');

      await expect(opened.save(original)).rejects.toThrow('household_read_only');

      for (const operation of [
        { kind: 'add-expense', value: expense },
        { kind: 'add-contribution', value: contribution },
        { kind: 'edit-expense', id: expense.id, changes: { description: 'Synthetic edit' } },
        { kind: 'edit-contribution', id: contribution.id, changes: { note: 'Synthetic edit' } },
        { kind: 'void-expense', id: expense.id },
        { kind: 'void-contribution', id: contribution.id },
        post,
      ] satisfies HouseholdOperation[]) {
        await expect(writeHousehold(load, [operation], signal, approve, { today })).rejects.toThrow(
          'household_read_only',
        );
      }

      await expect(storage.pending(replicaKey)).resolves.toBeUndefined();

      expect(pushes).toHaveLength(3);
      expect(approve).toHaveBeenCalledOnce();

      const completePin = await storage.pin(replicaKey);
      const completeRoot = await storage.unit(replicaKey, householdLedgerObjectId);
      const badIndex = { ...index, blocks: index.blocks.map((ref) => ({ ...ref, revision: 2 })) };

      const invalid = await seal(householdLedgerObjectId, 4, JSON.stringify(badIndex));

      append(invalid);

      await expect(replica().readObject()).rejects.toThrow('household_ledger_unreadable');

      await expect(storage.pin(replicaKey)).resolves.toEqual(completePin);

      await expect(storage.unit(replicaKey, householdLedgerObjectId)).resolves.toEqual(completeRoot);
    } finally {
      custody.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

it('requires approval for a current Household expense after the MCP session sees imported text', async () => {
  const snapshot = exampleSnapshot();
  const operation: HouseholdOperation = {
    kind: 'add-expense',
    value: { ...expense, id: crypto.randomUUID() },
  };
  const approve = vi.fn(async () => undefined);

  await expect(
    writeHousehold(async () => snapshot, [operation], signal, approve, { today, requireApproval: true }),
  ).resolves.toEqual({ status: 'declined' });

  expect(approve).toHaveBeenCalledOnce();
  expect(snapshot.save).not.toHaveBeenCalled();
});

function capacitySnapshot(expenses: number, contributions: number) {
  const snapshot = exampleSnapshot();

  snapshot.ledger.expenses.push(
    ...Array.from({ length: expenses - 1 }, () => ({ ...expense, id: crypto.randomUUID(), voided: true })),
  );
  snapshot.ledger.contributions.push(
    ...Array.from({ length: contributions - 1 }, () => ({ ...contribution, id: crypto.randomUUID(), voided: true })),
  );

  return snapshot;
}

it.each([319, 320, 379, 380, 399, 400])('reports whole-ledger capacity at %i in a different month', (used) => {
  const reply = queryHousehold(capacitySnapshot(used, used), { query: 'month', month: '2025-01' });

  expect(reply.data).toMatchObject({ expenses: [], contributions: [] });

  if (used < 320) {
    expect(reply.data).not.toHaveProperty('capacity');
  } else {
    expect(reply.data).toMatchObject({
      capacity: [
        { kind: 'expense', used, limit: 400, remaining: 400 - used },
        { kind: 'contribution', used, limit: 400, remaining: 400 - used },
      ],
    });
  }
});

it.each([
  { operation: newExpense, kind: 'expense' },
  { operation: newContribution, kind: 'contribution' },
  { operation: post, kind: 'expense' },
])('accepts the last $kind and rejects $operation.kind once full', async ({ operation, kind }) => {
  const near = capacitySnapshot(399, 399);
  const full = capacitySnapshot(400, 400);
  const approve = vi.fn(async (digest: string) => digest);

  await expect(writeHousehold(async () => near, [operation], signal, approve, { today })).resolves.toMatchObject({
    status: 'applied',
    data: { capacity: expect.arrayContaining([{ kind, used: 400, limit: 400, remaining: 0 }]) },
  });

  expect(near.save).toHaveBeenCalledOnce();

  approve.mockClear();

  await expect(writeHousehold(async () => full, [operation], signal, approve, { today })).rejects.toMatchObject({
    code: 'household_capacity_full',
    capacity: [{ kind, used: 400, limit: 400, remaining: 0 }],
  });

  expect(approve).not.toHaveBeenCalled();
  expect(full.save).not.toHaveBeenCalled();
});

it('checks both final batch counts before approval, including recurring and voided entries', async () => {
  const snapshot = capacitySnapshot(399, 400);
  const approve = vi.fn(async (digest: string) => digest);
  const operations = [voidExpense, newExpense, newExpense, post, newContribution];

  await expect(writeHousehold(async () => snapshot, operations, signal, approve, { today })).rejects.toMatchObject({
    code: 'household_batch_capacity',
    capacity: [
      { kind: 'expense', used: 399, limit: 400, remaining: 1 },
      { kind: 'contribution', used: 400, limit: 400, remaining: 0 },
    ],
  });

  expect(approve).not.toHaveBeenCalled();
  expect(snapshot.save).not.toHaveBeenCalled();

  await expect(
    writeHousehold(async () => snapshot, [newExpense, newExpense, voidExpense], signal, approve, { today }),
  ).resolves.toMatchObject({ status: 'applied' });

  expect(approve).toHaveBeenCalledOnce();
  expect(snapshot.save).toHaveBeenCalledOnce();
});

it('edits and voids both kinds at capacity and permits an idempotent retry', async () => {
  const snapshot = capacitySnapshot(400, 400);
  const approve = vi.fn(async (digest: string) => digest);

  await expect(
    writeHousehold(
      async () => snapshot,
      [editExpense, editContribution, voidExpense, voidContribution],
      signal,
      approve,
      { today },
    ),
  ).resolves.toMatchObject({ status: 'applied' });

  const updated = snapshot.save.mock.calls[0][0];

  expect(updated.expenses).toHaveLength(400);
  expect(updated.contributions).toHaveLength(400);
  expect(updated.expenses[0]).toMatchObject({ ...editExpense.changes, voided: true });
  expect(updated.contributions[0]).toMatchObject({ ...editContribution.changes, voided: true });

  snapshot.save.mockClear();

  await expect(
    writeHousehold(async () => snapshot, [{ kind: 'add-expense', value: expense }], signal, approve, { today }),
  ).resolves.toMatchObject({ status: 'applied' });

  expect(snapshot.save).not.toHaveBeenCalled();
});
