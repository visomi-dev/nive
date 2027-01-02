/* eslint-disable max-lines -- The IndexedDB transactions keep replica control and bootstrap pins consistent. */
import { z } from 'zod';
import {
  dataEnvelopeSchema,
  serializeDataEnvelope,
  membershipPinSchema,
  membershipRecordSchema,
  recoveryCopySchema,
  syncHeadSchema,
  syncStateUnit,
  syncStateUnitSchema,
  syncPendingWriteSchema,
  syncWriteMembers,
  VaultError,
  type DataEnvelope,
  type MembershipPin,
  type SyncEvent,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';

import {
  observePendingWrite,
  recoverPendingWrite,
  outboxVersion,
  requirePendingWriteHead,
  requireSameWriteTargets,
} from '../sync/pending-write';
import type { PendingWrite, ReplicaPin, ReplicaStorage } from '../sync/replica';

import { ReplicaDatabase, isStorageQuota, openDatabase, storageError } from './database';
import {
  type ReplicaMemory,
  attemptKey,
  diskTables,
  membershipKey,
  replicaRows,
  retiredKey,
  type ReplicaTables,
} from './replica-memory';
import {
  consumeLocalDraft,
  draftKey,
  localDraftSchema,
  outboxSchema,
  readLocalDraft,
  removeOutbox,
  requirePendingReplacement,
  sameDraft,
  setOutboxDraft,
  type DraftToDiscard,
  type StoredDraft,
} from './replica-outbox';

const pinSchema = syncHeadSchema.safeExtend({
  generation: z.number().int().min(1).max(2_147_483_647),
  epoch: z.number().int().min(1).max(2_147_483_647),
});
const bootstrapAttemptSchema = z.strictObject({
  primary: membershipRecordSchema,
  recovery: membershipRecordSchema.optional(),
  recoveryCopy: recoveryCopySchema.optional(),
  deferred: z.boolean(),
});

type BootstrapAttempt = z.infer<typeof bootstrapAttemptSchema>;

const fenceSchema = syncStateUnitSchema.extend({ envelope: z.null() });
const initial = (): ReplicaPin => ({ cursor: 0, checkpoint: null, generation: 1, epoch: 1 });
const same = (left: ReplicaPin, right: ReplicaPin) =>
  left.cursor === right.cursor &&
  left.checkpoint === right.checkpoint &&
  left.generation === right.generation &&
  left.epoch === right.epoch;

/** Ciphertext and allowlisted protocol metadata only. Pins and unit revisions commit atomically across tabs. */
export class IndexedDbReplicaStorage implements ReplicaStorage {
  private readonly disk: ReplicaTables;

  private writerFence?: <T>(work: () => Promise<T>) => Promise<T>;
  private memory?: ReplicaMemory;

  private constructor(private readonly database: ReplicaDatabase) {
    this.disk = diskTables(database);
  }

  useMemory(memory: ReplicaMemory): void {
    this.memory = memory;
  }

  encryptionUsage(id: string) {
    return this.memory?.encryptionUsage(id);
  }

  memoryCancellation(): AbortSignal | undefined {
    return this.memory?.cancellation;
  }

  /** Each open replica connection has one vault writer for its lifetime. */
  fenceWrites(fence: <T>(work: () => Promise<T>) => Promise<T>): void {
    this.writerFence ??= fence;
  }

  static async open(factory: IDBFactory | undefined, ownerId: string): Promise<IndexedDbReplicaStorage> {
    if (!factory) {
      throw new VaultError('unavailable');
    }

    const database = await openDatabase(
      new ReplicaDatabase(ownerId, factory),
      factory,
      ['pins', 'units', 'outbox'],
      null,
    );

    return new IndexedDbReplicaStorage(database);
  }

  async pin(id: string): Promise<ReplicaPin> {
    return this.read(id, (tables) => readPin(tables, id));
  }

  async hasVerifiedControl(id: string): Promise<boolean> {
    const stored = await this.read(id, (tables) => tables.pins.get(id));

    return stored !== undefined && pinSchema.safeParse(stored).success;
  }

  async membershipPin(id: string, durable = false): Promise<MembershipPin | undefined> {
    return this.read(durable ? undefined : id, (tables) => this.membershipFloor(tables, id));
  }

  bootstrapPin(id: string): Promise<MembershipPin | undefined> {
    return this.read(id, (tables) => readMembership(tables, JSON.stringify(['bootstrap', id])));
  }

  async bootstrapAttempt(id: string): Promise<BootstrapAttempt | undefined> {
    const raw = await this.read(id, (tables) => tables.table<unknown>('pins').get(attemptKey(id)));

    return bootstrapAttemptSchema.optional().parse(raw);
  }

  async retiredBootstraps(id: string): Promise<MembershipPin[]> {
    const raw = await this.read(id, (tables) => tables.table<unknown>('pins').get(retiredKey(id)));

    return membershipPinSchema.array().parse(raw ?? []);
  }

  async stageBootstrap(id: string, attempt: BootstrapAttempt, replaceDeferred = false): Promise<BootstrapAttempt> {
    const parsed = bootstrapAttemptSchema.parse(attempt);

    return this.runTransaction('rw', undefined, async (tables) => {
      const existing = await readAttempt(tables, id);

      const verified = await readMembership(tables, id);

      if (verified) {
        throw new VaultError('revision-conflict');
      }

      if (existing && !(replaceDeferred && existing.deferred && existing.primary.next === parsed.primary.next)) {
        return existing;
      }

      const key = membershipKey(JSON.stringify(['bootstrap', id]));
      const pin = { checkpoint: parsed.primary.next, epoch: parsed.primary.payload.epoch };
      const prior = await readMembership(tables, JSON.stringify(['bootstrap', id]));

      if (prior && prior.checkpoint !== pin.checkpoint) {
        await this.keepBootstrapPin(tables, id, prior);
      }

      await tables.table<MembershipPin>('pins').put(pin, key);

      await tables.table<BootstrapAttempt>('pins').put(parsed, attemptKey(id));

      return parsed;
    });
  }

  async retireBootstrap(id: string, expected: BootstrapAttempt): Promise<void> {
    await this.runTransaction('rw', undefined, async (tables) => {
      const current = await readAttempt(tables, id);
      const pin = await readMembership(tables, JSON.stringify(['bootstrap', id]));

      if (!(current?.primary.next === expected.primary.next && current.deferred === expected.deferred && pin)) {
        return;
      }

      await this.keepBootstrapPin(tables, id, pin);

      await tables.pins.delete(attemptKey(id));
    });
  }

  async advanceMembership(
    id: string,
    expected: MembershipPin | undefined,
    next: MembershipPin,
    durable = false,
  ): Promise<void> {
    const parsed = membershipPinSchema.parse(next);

    await this.runTransaction('rw', durable ? undefined : id, async (tables) => {
      const current = await this.membershipFloor(tables, id);
      const local = await readMembership(tables, id);

      if (current?.epoch === parsed.epoch && current.checkpoint === parsed.checkpoint) {
        if (local?.checkpoint !== current.checkpoint) {
          await tables.table<MembershipPin>('pins').put(parsed, membershipKey(id));
        }

        return;
      }

      const pinChanged = current?.checkpoint !== expected?.checkpoint || current?.epoch !== expected?.epoch;

      if (pinChanged || (current && parsed.epoch <= current.epoch)) {
        throw new VaultError('revision-conflict');
      }

      await tables.table<MembershipPin>('pins').put(parsed, membershipKey(id));

      await tables.pins.delete(membershipKey(JSON.stringify(['bootstrap', id])));

      await tables.pins.delete(attemptKey(id));

      await tables.pins.delete(retiredKey(id));
    });
  }

  async unit(id: string, objectId: string): Promise<DataEnvelope | undefined> {
    const value = await this.read(id, (tables) => tables.units.get(JSON.stringify([id, objectId])));

    return readUnit(value, objectId)?.envelope ?? undefined;
  }

  async revision(id: string, objectId: string): Promise<number> {
    const value = await this.read(id, (tables) => tables.units.get(JSON.stringify([id, objectId])));

    return readUnit(value, objectId)?.revision ?? 0;
  }

  async snapshot(id: string, expected: ReplicaPin): Promise<SyncStateUnit[]> {
    return this.runTransaction('r', id, async (tables) => {
      const current = await readPin(tables, id);

      if (!same(current, expected)) {
        throw new VaultError('revision-conflict');
      }

      return this.scopeUnits(tables, id);
    });
  }

  async pending(id: string): Promise<PendingWrite | undefined> {
    const pending = await this.pendingEntry(id);

    return pending?.value;
  }

  async pendingEntry(id: string) {
    return this.read(id, (tables) => readPending(tables, id));
  }

  async claimPending(id: string, operationId?: string): Promise<PendingWrite | undefined> {
    let value: PendingWrite | undefined;

    await this.writeOutbox(id, async (tables) => {
      const pending = await readPending(tables, id);

      if (pending?.draft && (operationId === undefined || pending.value.operationId === operationId)) {
        await tables.outbox.put({ ...pending, draft: false }, id);
      }

      value = pending?.value;
    });

    return value;
  }

  async pendingSeen(id: string, operationId: string): Promise<boolean> {
    const value = await this.read(id, (tables) => tables.outbox.get(id));
    const result = outboxSchema.safeParse(value);

    return (
      result.success && result.data.value.operationId === operationId && result.data.seen && !result.data.needsRebase
    );
  }

  async requiresRebase(id: string, operationId: string): Promise<boolean> {
    const value = await this.read(id, (tables) => tables.outbox.get(id));
    const result = outboxSchema.safeParse(value);

    if (!result.success || result.data.value.operationId !== operationId) {
      return false;
    }

    return result.data.needsRebase === true;
  }

  async localDraft(key: string): Promise<StoredDraft | undefined> {
    const memoryId = this.memory?.id;
    const id = memoryId && key.startsWith(`${JSON.stringify([memoryId]).slice(0, -1)},`) ? memoryId : undefined;
    const value = await this.read(id, (tables) => tables.outbox.get(draftKey(key)));

    return readLocalDraft(value);
  }

  async saveLocalDraft(
    key: string,
    expected: StoredDraft | undefined,
    next: StoredDraft | undefined,
    current: () => void,
    owner: string | { replicaId: string; operationId: string },
  ): Promise<void> {
    const replicaId = typeof owner === 'string' ? owner : owner.replicaId;

    await this.writeOutbox(replicaId, async (tables) => {
      const previousRaw = await tables.outbox.get(draftKey(key));
      const previous = readLocalDraft(previousRaw);
      const pending = await tables.outbox.get(replicaId);
      const expectedOwner =
        typeof owner === 'string'
          ? pending === undefined
          : outboxSchema.safeParse(pending).data?.value.operationId === owner.operationId;

      current();

      if (!sameDraft(previous, expected) || (next && !expectedOwner)) {
        throw new VaultError('revision-conflict');
      }

      const id = draftKey(key);

      if (next) {
        await tables.table<StoredDraft>('outbox').put(localDraftSchema.parse(next), id);
      } else {
        await tables.outbox.delete(id);
      }

      current();
    });
  }

  /** Clear auxiliary records after their source is resolved or their local binding is retired. */
  async removeLocalDrafts(replicaId: string, keys: readonly string[], primaryDraftKey?: string): Promise<void> {
    await this.writeOutbox(replicaId, async ({ outbox }) => {
      if (primaryDraftKey !== undefined) {
        const pending = await outbox.get(replicaId);
        const primary = await outbox.get(draftKey(primaryDraftKey));

        if (pending !== undefined || primary !== undefined) {
          return;
        }
      }

      for (const key of keys) {
        await outbox.delete(draftKey(key));
      }
    });
  }

  async enqueue(
    id: string,
    write: PendingWrite,
    expected?: ReplicaPin,
    {
      current: authorize,
      replaceDraft,
      replaceRejected,
      localDraft,
      keptDraft,
      localDraftId,
      editable,
    }: {
      current?: () => void;
      replaceDraft?: string;
      replaceRejected?: string;
      localDraft?: { key: string; envelope: StoredDraft };
      keptDraft?: { key: string; envelope: StoredDraft };
      localDraftId?: string;
      editable?: true;
    } = {},
  ): Promise<void> {
    if (localDraft && !expected) {
      throw new VaultError('writer-sync-required');
    }

    const parsed = syncPendingWriteSchema.safeParse(write);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    const { data: value } = parsed;

    await this.writeOutbox(id, async (tables) => {
      if (expected) {
        const pin = await readPin(tables, id);

        if (!same(pin, expected)) {
          throw new VaultError('writer-sync-required');
        }

        requirePendingWriteHead(value, expected);
      }

      const raw = await tables.outbox.get(id);
      const current = outboxSchema.safeParse(raw).data;

      requirePendingReplacement(raw, current, value, { replaceDraft, replaceRejected, expected });

      const pin = await readPin(tables, id);

      await this.requireDiskFloor(tables, id, pin, pin, []);

      authorize?.();
      requirePendingWriteHead(value, pin);

      await this.requireRevisions(tables, id, value);

      if (localDraft) {
        await consumeLocalDraft(tables, localDraft, raw, authorize);
      }

      if (current && replaceDraft === undefined && replaceRejected === undefined) {
        await tables.outbox.put(current, id);
      } else {
        await tables.outbox.put({ version: outboxVersion, value, seen: false, draft: editable === true }, id);

        await setOutboxDraft(tables, id, value.operationId, localDraftId);
      }

      if (keptDraft) {
        // The review copy must follow its write even if the tab closes immediately after enqueueing.
        const kept = localDraftSchema.parse(keptDraft.envelope);

        await tables.table<StoredDraft>('outbox').put(kept, draftKey(keptDraft.key));
      }

      authorize?.();
    });
  }

  async acknowledged(id: string, operationId: string): Promise<void> {
    await this.writeOutbox(id, async (tables) => {
      const raw = await tables.outbox.get(id);
      const current = outboxSchema.safeParse(raw);

      if (
        !current.success ||
        current.data.value.operationId !== operationId ||
        !current.data.seen ||
        current.data.needsRebase
      ) {
        throw new VaultError('corrupt');
      }

      await removeOutbox(tables, id, operationId);
    });
  }

  async resolve(id: string, operationId: string, replacement: PendingWrite | null, automatic?: boolean): Promise<void>;
  /** On discard with a draft candidate, report whether the operation had a recorded association. */
  async resolve(
    id: string,
    operationId: string,
    replacement: PendingWrite | null,
    automatic?: boolean,
    draft?: DraftToDiscard,
  ): Promise<boolean | void>;
  async resolve(
    id: string,
    operationId: string,
    replacement: PendingWrite | null,
    automatic = false,
    draft?: DraftToDiscard,
  ): Promise<boolean | void> {
    const parsed = replacement === null ? null : syncPendingWriteSchema.safeParse(replacement);

    if (parsed && !parsed.success) {
      throw new VaultError('corrupt');
    }

    return this.writeOutbox(id, async (tables) => {
      const raw = await tables.outbox.get(id);
      const pending = outboxSchema.safeParse(raw);
      const observed =
        Boolean(pending.data?.seen) || Boolean(pending.data?.observed) || Boolean(pending.data?.needsRebase);

      if (!pending.success || pending.data.value.operationId !== operationId || (automatic && observed)) {
        throw new VaultError('revision-conflict');
      }

      if (!parsed) {
        return removeOutbox(tables, id, operationId, draft);
      }

      const value = parsed.data;

      requireSameWriteTargets(pending.data.value, value);

      const pinned = await tables.pins.get(id);
      const pin = pinned === undefined ? initial() : pinSchema.safeParse(pinned).data;

      requirePendingWriteHead(value, pin);

      await this.requireRevisions(tables, id, value);

      await tables.outbox.put({ version: outboxVersion, value, seen: false }, id);

      await setOutboxDraft(tables, id, operationId);

      return undefined;
    });
  }

  /** Retain an authorized roster floor even if synchronization or its view is interrupted. */
  async advanceControl(id: string, minimum: Pick<ReplicaPin, 'epoch' | 'generation'>): Promise<void> {
    await this.runTransaction('rw', id, async (tables) => {
      const current = await readPin(tables, id);
      const next = pinSchema.safeParse({
        ...current,
        epoch: Math.max(current.epoch, minimum.epoch),
        generation: Math.max(current.generation, minimum.generation),
      });

      if (
        !Number.isSafeInteger(minimum.epoch) ||
        minimum.epoch < 1 ||
        !Number.isSafeInteger(minimum.generation) ||
        minimum.generation < 1 ||
        !next.success
      ) {
        throw new VaultError('corrupt');
      }

      await tables.pins.put(next.data, id);
    });
  }

  async commit(
    id: string,
    expected: ReplicaPin,
    next: ReplicaPin,
    events: readonly SyncEvent[],
    replacement?: { units: readonly SyncStateUnit[]; signal: AbortSignal },
  ): Promise<void> {
    const parsed = pinSchema.safeParse(next);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    await this.runTransaction('rw', id, async (tables) => {
      const raw = await tables.pins.get(id);
      const current = raw === undefined ? initial() : pinSchema.safeParse(raw).data;

      if (!current || !same(current, expected)) {
        throw new VaultError('revision-conflict');
      }

      await this.requireDiskFloor(tables, id, current, parsed.data, events);

      const outbox = await tables.outbox.get(id);
      const pending = outboxSchema.safeParse(outbox);

      if (outbox !== undefined && !pending.success) {
        throw new VaultError('corrupt');
      }

      if (replacement) {
        replacement.signal.throwIfAborted();

        await this.installSnapshot(tables, id, replacement.units);

        if (pending.success) {
          const progress = recoverPendingWrite(pending.data.value, pending.data, replacement.units, events);

          await tables.outbox.put({ ...pending.data, ...progress }, id);
        }
      } else if (pending.success && !pending.data.seen) {
        const { needsRebase, ...entry } = pending.data;
        const progress = observePendingWrite(entry.value, events, entry.observed);

        if (progress.observed > 0) {
          await tables.outbox.put({ ...entry, ...progress, needsRebase: progress.seen ? undefined : needsRebase }, id);
        }
      }

      await this.storeEvents(tables, id, events);

      await tables.pins.put(parsed.data, id);

      replacement?.signal.throwIfAborted();
    });
  }

  close(): void {
    this.database.close();
  }

  private memoryFor(id: string | undefined) {
    return id !== undefined && this.memory?.id === id ? this.memory : undefined;
  }

  private async keepBootstrapPin(tables: ReplicaTables, id: string, pin: MembershipPin): Promise<void> {
    const raw = await tables.table<unknown>('pins').get(retiredKey(id));
    const retired = membershipPinSchema.array().parse(raw ?? []);

    if (retired.every(({ checkpoint }) => !(checkpoint === pin.checkpoint))) {
      await tables.table<MembershipPin[]>('pins').put([...retired, pin], retiredKey(id));
    }
  }

  private async requireRevisions(tables: ReplicaTables, id: string, value: PendingWrite): Promise<void> {
    for (const { envelope, expectedRevision } of syncWriteMembers(value)) {
      const { objectId } = envelope.context;
      const raw = await tables.units.get(JSON.stringify([id, objectId]));
      const revision = readUnit(raw, objectId)?.revision ?? 0;

      if (revision !== expectedRevision) {
        throw new VaultError('revision-conflict');
      }
    }
  }

  private async storeEvents(tables: ReplicaTables, id: string, events: readonly SyncEvent[]): Promise<void> {
    for (const event of events) {
      const envelope = dataEnvelopeSchema.safeParse(event.envelope);

      if (!envelope.success) {
        throw new VaultError('corrupt');
      }

      const key = JSON.stringify([id, envelope.data.context.objectId]);
      const existing = await tables.units.get(key);
      const stored = readUnit(existing, envelope.data.context.objectId);

      if (
        envelope.data.context.revision !== (stored?.revision ?? 0) + 1 ||
        (stored && envelope.data.context.key.generation < stored.generation)
      ) {
        throw new VaultError('revision-conflict');
      }

      await tables.units.put(envelope.data, key);
    }
  }

  private async scopeUnits(tables: ReplicaTables, id: string): Promise<SyncStateUnit[]> {
    const rows = await tables.scopeUnits(id);

    return rows.map(({ key, value }) => {
      const [, objectId] = JSON.parse(String(key));
      const unit = readUnit(value, objectId)!;

      return unit.envelope ? syncStateUnit(unit.envelope) : unit;
    });
  }

  private async installSnapshot(tables: ReplicaTables, id: string, units: readonly SyncStateUnit[]): Promise<void> {
    const incoming = new Map(units.map((unit) => [unit.objectId, unit]));
    const stored = await this.scopeUnits(tables, id);

    for (const previous of stored) {
      const next = incoming.get(previous.objectId);

      if (
        !next ||
        next.revision < previous.revision ||
        next.generation < previous.generation ||
        (next.revision === previous.revision && !sameUnit(next, previous))
      ) {
        throw new VaultError('revision-conflict');
      }
    }

    for (const { objectId, revision, generation, envelope } of units) {
      await tables.units.put(
        envelope ?? { objectId, revision, generation, envelope: null },
        JSON.stringify([id, objectId]),
      );
    }
  }

  private async membershipFloor(tables: ReplicaTables, id: string): Promise<MembershipPin | undefined> {
    const local = await readMembership(tables, id);

    if (tables === this.disk) {
      return local;
    }

    const disk = await readMembership(this.disk, id);

    if (disk && local?.epoch === disk.epoch && local.checkpoint !== disk.checkpoint) {
      throw new VaultError('revision-conflict');
    }

    return disk && disk.epoch > (local?.epoch ?? 0) ? disk : local;
  }

  private async requireDiskFloor(
    tables: ReplicaTables,
    id: string,
    before: ReplicaPin,
    next: ReplicaPin,
    events: readonly SyncEvent[],
  ): Promise<void> {
    if (tables === this.disk) {
      return;
    }

    const floor = await readPin(this.disk, id);
    const anchored = floor.cursor === next.cursor ? next.checkpoint : before.checkpoint;
    const onBoundary = floor.cursor === next.cursor || floor.cursor === before.cursor;
    const checkpoint = onBoundary ? anchored : events.find(({ cursor }) => cursor === floor.cursor)?.checkpoint;

    if (
      next.epoch < floor.epoch ||
      next.generation < floor.generation ||
      next.cursor < floor.cursor ||
      (floor.cursor >= before.cursor && checkpoint !== floor.checkpoint)
    ) {
      throw new VaultError('revision-conflict');
    }
  }

  private async read<T>(id: string | undefined, work: (tables: ReplicaTables) => Promise<T>): Promise<T> {
    try {
      const memory = this.memoryFor(id);

      memory?.assertCurrent();

      const result = await (memory?.active ? memory.read(work) : work(this.disk));

      return result;
    } catch (error) {
      throw storageError(error);
    }
  }

  private writeOutbox<T>(id: string, work: (tables: ReplicaTables) => Promise<T>): Promise<T> {
    const commit = () => this.runTransaction('rw', id, work, true);

    return this.writerFence ? this.writerFence(commit) : commit();
  }

  private async runTransaction<T>(
    mode: 'r' | 'rw',
    id: string | undefined,
    work: (tables: ReplicaTables) => Promise<T>,
    fenced = false,
  ): Promise<T> {
    const run = () => this.diskTransaction(mode, async () => work(this.disk));
    const memory = this.memoryFor(id);

    memory?.assertCurrent();

    if (!memory || mode === 'r') {
      return memory?.active && this.database.isOpen() ? memory.read(work) : run();
    }

    return memory.serialize(async () => {
      memory.assertCurrent();

      if (!this.database.isOpen()) {
        throw new VaultError('unavailable');
      }

      try {
        if (!memory.active && !memory.counterInMemory) {
          const result = await run();

          return result;
        }
      } catch (error) {
        if (!isStorageQuota(error)) {
          throw error;
        }
      }

      const writeMemory = async () => {
        const seed = async () => replicaRows(this.database, memory.id);
        const baseline = await (memory.active ? undefined : this.diskTransaction('r', seed));
        const result = await memory.write(work, baseline);

        await memory.restore(this.database);

        memory.assertCurrent();

        return result;
      };

      return this.writerFence && !fenced ? this.writerFence(writeMemory) : writeMemory();
    });
  }

  private async diskTransaction<T>(mode: 'r' | 'rw', work: () => Promise<T>): Promise<T> {
    try {
      const result = await this.database.transaction(
        mode,
        this.database.pins,
        this.database.units,
        this.database.outbox,
        work,
      );

      return result;
    } catch (error) {
      throw storageError(error);
    }
  }
}

async function readAttempt(tables: ReplicaTables, id: string): Promise<BootstrapAttempt | undefined> {
  const raw = await tables.table<unknown>('pins').get(attemptKey(id));

  return bootstrapAttemptSchema.optional().parse(raw);
}

async function readPin(tables: ReplicaTables, id: string): Promise<ReplicaPin> {
  const value = await tables.pins.get(id);

  return parsePin(value);
}

function parsePin(value: unknown): ReplicaPin {
  if (value === undefined) {
    return initial();
  }

  const result = pinSchema.safeParse(value);

  if (!result.success) {
    throw new VaultError('corrupt');
  }

  return result.data;
}

async function readMembership(tables: ReplicaTables, id: string): Promise<MembershipPin | undefined> {
  const value = await tables.table<unknown>('pins').get(membershipKey(id));
  const parsed = membershipPinSchema.safeParse(value);

  if (value !== undefined && !parsed.success) {
    throw new VaultError('corrupt');
  }

  return parsed.data;
}

async function readPending(tables: ReplicaTables, id: string) {
  const value = await tables.outbox.get(id);
  const parsed = outboxSchema.safeParse(value);

  if (value !== undefined && !parsed.success) {
    throw new VaultError('corrupt');
  }

  return parsed.data;
}

function readUnit(raw: unknown, objectId: string): SyncStateUnit | undefined {
  if (raw === undefined) {
    return;
  }

  const stored = dataEnvelopeSchema.safeParse(raw);
  const unit = stored.success
    ? { ...syncStateUnit(stored.data), envelope: stored.data }
    : fenceSchema.safeParse(raw).data;

  if (unit?.objectId !== objectId) {
    throw new VaultError('corrupt');
  }

  return unit;
}

function sameUnit(left: SyncStateUnit, right: SyncStateUnit): boolean {
  return (
    left.generation === right.generation &&
    (left.envelope && serializeDataEnvelope(left.envelope)) ===
      (right.envelope && serializeDataEnvelope(right.envelope))
  );
}
