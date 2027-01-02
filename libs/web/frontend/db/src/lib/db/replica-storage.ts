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

import { ReplicaDatabase, openDatabase, storageError } from './database';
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
const attemptKey = (id: string) => JSON.stringify(['bootstrap-attempt', id]);
const retiredKey = (id: string) => JSON.stringify(['bootstrap-retired', id]);

const fenceSchema = syncStateUnitSchema.extend({ envelope: z.null() });
const initial = (): ReplicaPin => ({ cursor: 0, checkpoint: null, generation: 1, epoch: 1 });
const same = (left: ReplicaPin, right: ReplicaPin) =>
  left.cursor === right.cursor &&
  left.checkpoint === right.checkpoint &&
  left.generation === right.generation &&
  left.epoch === right.epoch;

/** Ciphertext and allowlisted protocol metadata only. Pins and unit revisions commit atomically across tabs. */
export class IndexedDbReplicaStorage implements ReplicaStorage {
  private writerFence?: <T>(work: () => Promise<T>) => Promise<T>;

  private constructor(private readonly database: ReplicaDatabase) {}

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
    const value = await this.read('pins', id);

    if (value === undefined) {
      return initial();
    }

    const result = pinSchema.safeParse(value);

    if (!result.success) {
      throw new VaultError('corrupt');
    }

    return result.data;
  }

  async hasVerifiedControl(id: string): Promise<boolean> {
    const stored = await this.read('pins', id);

    return stored !== undefined && pinSchema.safeParse(stored).success;
  }

  async membershipPin(id: string): Promise<MembershipPin | undefined> {
    const value = await this.read('pins', JSON.stringify(['membership', id]));
    const parsed = membershipPinSchema.safeParse(value);

    if (value !== undefined && !parsed.success) {
      throw new VaultError('corrupt');
    }

    return parsed.data;
  }

  bootstrapPin(id: string): Promise<MembershipPin | undefined> {
    return this.membershipPin(JSON.stringify(['bootstrap', id]));
  }

  async bootstrapAttempt(id: string): Promise<BootstrapAttempt | undefined> {
    const raw = await this.read('pins', attemptKey(id));

    return bootstrapAttemptSchema.optional().parse(raw);
  }

  async retiredBootstraps(id: string): Promise<MembershipPin[]> {
    const raw = await this.read('pins', retiredKey(id));

    return membershipPinSchema.array().parse(raw ?? []);
  }

  async stageBootstrap(id: string, attempt: BootstrapAttempt, replaceDeferred = false): Promise<BootstrapAttempt> {
    const parsed = bootstrapAttemptSchema.parse(attempt);

    return this.transaction(async () => {
      const existing = await this.bootstrapAttempt(id);

      const verified = await this.membershipPin(id);

      if (verified) {
        throw new VaultError('revision-conflict');
      }

      if (existing && !(replaceDeferred && existing.deferred && existing.primary.next === parsed.primary.next)) {
        return existing;
      }

      const key = JSON.stringify(['membership', JSON.stringify(['bootstrap', id])]);
      const pin = { checkpoint: parsed.primary.next, epoch: parsed.primary.payload.epoch };
      const prior = await this.bootstrapPin(id);

      if (prior && prior.checkpoint !== pin.checkpoint) {
        await this.keepBootstrapPin(id, prior);
      }

      await this.database.table<MembershipPin, string>('pins').put(pin, key);

      await this.database.table<BootstrapAttempt, string>('pins').put(parsed, attemptKey(id));

      return parsed;
    });
  }

  async retireBootstrap(id: string, expected: BootstrapAttempt): Promise<void> {
    await this.transaction(async () => {
      const current = await this.bootstrapAttempt(id);
      const pin = await this.bootstrapPin(id);

      if (!(current?.primary.next === expected.primary.next && current.deferred === expected.deferred && pin)) {
        return;
      }

      await this.keepBootstrapPin(id, pin);

      await this.database.pins.delete(attemptKey(id));
    });
  }

  async advanceMembership(id: string, expected: MembershipPin | undefined, next: MembershipPin): Promise<void> {
    const parsed = membershipPinSchema.parse(next);

    await this.transaction(async () => {
      const current = await this.membershipPin(id);

      if (current?.epoch === parsed.epoch && current.checkpoint === parsed.checkpoint) {
        return;
      }

      const pinChanged = current?.checkpoint !== expected?.checkpoint || current?.epoch !== expected?.epoch;

      if (pinChanged || (current && parsed.epoch <= current.epoch)) {
        throw new VaultError('revision-conflict');
      }

      await this.database.table<MembershipPin, string>('pins').put(parsed, JSON.stringify(['membership', id]));

      await this.database.pins.delete(JSON.stringify(['membership', JSON.stringify(['bootstrap', id])]));

      await this.database.pins.delete(attemptKey(id));

      await this.database.pins.delete(retiredKey(id));
    });
  }

  async unit(id: string, objectId: string): Promise<DataEnvelope | undefined> {
    const value = await this.read('units', JSON.stringify([id, objectId]));

    return readUnit(value, objectId)?.envelope ?? undefined;
  }

  async revision(id: string, objectId: string): Promise<number> {
    const value = await this.read('units', JSON.stringify([id, objectId]));

    return readUnit(value, objectId)?.revision ?? 0;
  }

  async snapshot(id: string, expected: ReplicaPin): Promise<SyncStateUnit[]> {
    return this.runTransaction('r', async () => {
      const current = await this.pin(id);

      if (!same(current, expected)) {
        throw new VaultError('revision-conflict');
      }

      return this.scopeUnits(id);
    });
  }

  async pending(id: string): Promise<PendingWrite | undefined> {
    const pending = await this.pendingEntry(id);

    return pending?.value;
  }

  async pendingEntry(id: string) {
    const value = await this.read('outbox', id);

    if (value === undefined) {
      return undefined;
    }

    const result = outboxSchema.safeParse(value);

    if (!result.success) {
      throw new VaultError('corrupt');
    }

    return result.data;
  }

  async claimPending(id: string, operationId?: string): Promise<PendingWrite | undefined> {
    let value: PendingWrite | undefined;

    await this.writeOutbox(async () => {
      const pending = await this.pendingEntry(id);

      if (pending?.draft && (operationId === undefined || pending.value.operationId === operationId)) {
        await this.database.outbox.put({ ...pending, draft: false }, id);
      }

      value = pending?.value;
    });

    return value;
  }

  async pendingSeen(id: string, operationId: string): Promise<boolean> {
    const value = await this.read('outbox', id);
    const result = outboxSchema.safeParse(value);

    return (
      result.success && result.data.value.operationId === operationId && result.data.seen && !result.data.needsRebase
    );
  }

  async requiresRebase(id: string, operationId: string): Promise<boolean> {
    const value = await this.read('outbox', id);
    const result = outboxSchema.safeParse(value);

    if (!result.success || result.data.value.operationId !== operationId) {
      return false;
    }

    return result.data.needsRebase === true;
  }

  async localDraft(key: string): Promise<StoredDraft | undefined> {
    const value = await this.read('outbox', draftKey(key));

    return readLocalDraft(value);
  }

  async saveLocalDraft(
    key: string,
    expected: StoredDraft | undefined,
    next: StoredDraft | undefined,
    current: () => void,
    owner: string | { replicaId: string; operationId: string },
  ): Promise<void> {
    await this.writeOutbox(async () => {
      const previous = await this.localDraft(key);
      const replicaId = typeof owner === 'string' ? owner : owner.replicaId;
      const pending = await this.database.outbox.get(replicaId);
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
        await this.database.table<StoredDraft, string>('outbox').put(localDraftSchema.parse(next), id);
      } else {
        await this.database.outbox.delete(id);
      }

      current();
    });
  }

  /** Clear auxiliary records after their source is resolved or their local binding is retired. */
  async removeLocalDrafts(
    keys: readonly string[],
    parent?: { replicaId: string; primaryDraftKey: string },
  ): Promise<void> {
    await this.writeOutbox(async () => {
      const outbox = this.database.outbox;

      if (parent) {
        const rows = await outbox.bulkGet([parent.replicaId, draftKey(parent.primaryDraftKey)]);

        if (rows.some((row) => row !== undefined)) {
          return;
        }
      }

      await outbox.bulkDelete(keys.map(draftKey));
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

    await this.writeOutbox(async () => {
      if (expected) {
        const pin = await this.pin(id);

        if (!same(pin, expected)) {
          throw new VaultError('writer-sync-required');
        }

        requirePendingWriteHead(value, expected);
      }

      const raw = await this.database.outbox.get(id);
      const current = outboxSchema.safeParse(raw).data;

      requirePendingReplacement(raw, current, value, { replaceDraft, replaceRejected, expected });

      const pin = await this.pin(id);

      authorize?.();
      requirePendingWriteHead(value, pin);

      await this.requireRevisions(id, value);

      if (localDraft) {
        await consumeLocalDraft(this.database, localDraft, raw, authorize);
      }

      if (current && replaceDraft === undefined && replaceRejected === undefined) {
        await this.database.outbox.put(current, id);
      } else {
        await this.database.outbox.put({ version: outboxVersion, value, seen: false, draft: editable === true }, id);

        await setOutboxDraft(this.database, id, value.operationId, localDraftId);
      }

      if (keptDraft) {
        // The review copy must follow its write even if the tab closes immediately after enqueueing.
        const kept = localDraftSchema.parse(keptDraft.envelope);

        await this.database.table<StoredDraft, string>('outbox').put(kept, draftKey(keptDraft.key));
      }

      authorize?.();
    });
  }

  async acknowledged(id: string, operationId: string): Promise<void> {
    await this.writeOutbox(async () => {
      const raw = await this.database.outbox.get(id);
      const current = outboxSchema.safeParse(raw);

      if (
        !current.success ||
        current.data.value.operationId !== operationId ||
        !current.data.seen ||
        current.data.needsRebase
      ) {
        throw new VaultError('corrupt');
      }

      await removeOutbox(this.database, id, operationId);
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

    return this.writeOutbox(async () => {
      const raw = await this.database.outbox.get(id);
      const pending = outboxSchema.safeParse(raw);
      const observed =
        Boolean(pending.data?.seen) || Boolean(pending.data?.observed) || Boolean(pending.data?.needsRebase);

      if (!pending.success || pending.data.value.operationId !== operationId || (automatic && observed)) {
        throw new VaultError('revision-conflict');
      }

      if (!parsed) {
        return removeOutbox(this.database, id, operationId, draft);
      }

      const value = parsed.data;

      requireSameWriteTargets(pending.data.value, value);

      const pinned = await this.database.pins.get(id);
      const pin = pinned === undefined ? initial() : pinSchema.safeParse(pinned).data;

      requirePendingWriteHead(value, pin);

      await this.requireRevisions(id, value);

      await this.database.outbox.put({ version: outboxVersion, value, seen: false }, id);

      await setOutboxDraft(this.database, id, operationId);

      return undefined;
    });
  }

  /** Retain an authorized roster floor even if synchronization or its view is interrupted. */
  async advanceControl(id: string, minimum: Pick<ReplicaPin, 'epoch' | 'generation'>): Promise<void> {
    await this.transaction(async () => {
      const current = await this.pin(id);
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

      await this.database.pins.put(next.data, id);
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

    await this.transaction(async () => {
      const raw = await this.database.pins.get(id);
      const current = raw === undefined ? initial() : pinSchema.safeParse(raw).data;

      if (!current || !same(current, expected)) {
        throw new VaultError('revision-conflict');
      }

      const outbox = await this.database.outbox.get(id);
      const pending = outboxSchema.safeParse(outbox);

      if (outbox !== undefined && !pending.success) {
        throw new VaultError('corrupt');
      }

      if (replacement) {
        replacement.signal.throwIfAborted();

        await this.installSnapshot(id, replacement.units);

        if (pending.success) {
          const progress = recoverPendingWrite(pending.data.value, pending.data, replacement.units, events);

          await this.database.outbox.put({ ...pending.data, ...progress }, id);
        }
      } else if (pending.success && !pending.data.seen) {
        const { needsRebase, ...entry } = pending.data;
        const progress = observePendingWrite(entry.value, events, entry.observed);

        if (progress.observed > 0) {
          await this.database.outbox.put(
            { ...entry, ...progress, needsRebase: progress.seen ? undefined : needsRebase },
            id,
          );
        }
      }

      await this.storeEvents(id, events);

      await this.database.pins.put(parsed.data, id);

      replacement?.signal.throwIfAborted();
    });
  }

  close(): void {
    this.database.close();
  }

  private async keepBootstrapPin(id: string, pin: MembershipPin): Promise<void> {
    const retired = await this.retiredBootstraps(id);

    if (retired.every(({ checkpoint }) => !(checkpoint === pin.checkpoint))) {
      await this.database.table<MembershipPin[], string>('pins').put([...retired, pin], retiredKey(id));
    }
  }

  private async requireRevisions(id: string, value: PendingWrite): Promise<void> {
    for (const { envelope, expectedRevision } of syncWriteMembers(value)) {
      const revision = await this.revision(id, envelope.context.objectId);

      if (revision !== expectedRevision) {
        throw new VaultError('revision-conflict');
      }
    }
  }

  private async storeEvents(id: string, events: readonly SyncEvent[]): Promise<void> {
    for (const event of events) {
      const envelope = dataEnvelopeSchema.safeParse(event.envelope);

      if (!envelope.success) {
        throw new VaultError('corrupt');
      }

      const key = JSON.stringify([id, envelope.data.context.objectId]);
      const existing = await this.database.units.get(key);
      const stored = readUnit(existing, envelope.data.context.objectId);

      if (
        envelope.data.context.revision !== (stored?.revision ?? 0) + 1 ||
        (stored && envelope.data.context.key.generation < stored.generation)
      ) {
        throw new VaultError('revision-conflict');
      }

      await this.database.units.put(envelope.data, key);
    }
  }

  private async scopeUnits(id: string): Promise<SyncStateUnit[]> {
    const prefix = `${JSON.stringify([id]).slice(0, -1)},`;
    const units: SyncStateUnit[] = [];

    await this.database.units
      .where(':id')
      .between(prefix, `${prefix}\uffff`)
      .each((value, cursor) => {
        const [, objectId] = JSON.parse(String(cursor.primaryKey));
        const unit = readUnit(value, objectId)!;

        units.push(unit.envelope ? syncStateUnit(unit.envelope) : unit);
      });

    return units;
  }

  private async installSnapshot(id: string, units: readonly SyncStateUnit[]): Promise<void> {
    const incoming = new Map(units.map((unit) => [unit.objectId, unit]));
    const stored = await this.scopeUnits(id);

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
      await this.database.units.put(
        envelope ?? { objectId, revision, generation, envelope: null },
        JSON.stringify([id, objectId]),
      );
    }
  }

  private async read(store: string, id: string): Promise<unknown> {
    try {
      const value = await this.database.table<unknown, string>(store).get(id);

      return value;
    } catch (error) {
      throw storageError(error);
    }
  }

  private transaction<T>(work: () => Promise<T>): Promise<T> {
    return this.runTransaction('rw', work);
  }

  private writeOutbox<T>(work: () => Promise<T>): Promise<T> {
    const commit = () => this.transaction(work);

    return this.writerFence ? this.writerFence(commit) : commit();
  }

  private async runTransaction<T>(mode: 'r' | 'rw', work: () => Promise<T>): Promise<T> {
    try {
      // Only IndexedDB promises belong here: AEAD and HTTP complete before entering this transaction.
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
