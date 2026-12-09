/* eslint-disable max-lines -- Pin, snapshot, and outbox changes share the same atomic IndexedDB transaction. */
import { z } from 'zod';
import {
  dataEnvelopeSchema,
  membershipPinSchema,
  serializeDataEnvelope,
  syncHeadSchema,
  syncStateUnit,
  syncStateUnitSchema,
  syncWriteSchema,
  VaultError,
  type DataEnvelope,
  type MembershipPin,
  type SyncEvent,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';

import type { PendingWrite, ReplicaPin, ReplicaStorage } from '../sync/replica';

import { ReplicaDatabase, openDatabase, storageError } from './database';
import { outboxSchema } from './replica-outbox';

const pinSchema = syncHeadSchema.safeExtend({
  generation: z.number().int().min(1).max(2_147_483_647),
  epoch: z.number().int().min(1).max(2_147_483_647),
});
const fenceSchema = syncStateUnitSchema.extend({ envelope: z.null() });
const initial = (): ReplicaPin => ({ cursor: 0, checkpoint: null, generation: 1, epoch: 1 });
const same = (left: ReplicaPin, right: ReplicaPin) =>
  left.cursor === right.cursor &&
  left.checkpoint === right.checkpoint &&
  left.generation === right.generation &&
  left.epoch === right.epoch;

/** Ciphertext and allowlisted protocol metadata only. Pins and unit revisions commit atomically across tabs. */
export class IndexedDbReplicaStorage implements ReplicaStorage {
  private constructor(private readonly database: ReplicaDatabase) {}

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

  async stageBootstrap(id: string, pin: MembershipPin): Promise<void> {
    const parsed = membershipPinSchema.parse(pin);

    await this.transaction(async () => {
      const existing = await this.membershipPin(id);

      if (existing) {
        throw new VaultError('revision-conflict');
      }

      const key = JSON.stringify(['membership', JSON.stringify(['bootstrap', id])]);

      await this.database.table<MembershipPin, string>('pins').put(parsed, key);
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

  async claimPending(id: string): Promise<PendingWrite | undefined> {
    let value: PendingWrite | undefined;

    await this.transaction(async () => {
      const pending = await this.pendingEntry(id);

      if (pending?.draft) {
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

    return result.success && result.data.value.operationId === operationId && result.data.needsRebase === true;
  }

  async localDraft(key: string): Promise<DataEnvelope | undefined> {
    const value = await this.read('outbox', this.draftKey(key));
    const draft = dataEnvelopeSchema.safeParse(value);

    if (value !== undefined && !draft.success) {
      throw new VaultError('corrupt');
    }

    return draft.data;
  }

  async saveLocalDraft(
    key: string,
    expected: DataEnvelope | undefined,
    next: DataEnvelope | undefined,
    current: () => void,
    replicaId: string,
  ): Promise<void> {
    await this.transaction(async () => {
      const previous = await this.localDraft(key);
      const pending = await this.database.outbox.get(replicaId);

      current();

      if (!this.sameDraft(previous, expected) || (next && pending !== undefined)) {
        throw new VaultError('revision-conflict');
      }

      const id = this.draftKey(key);

      if (next) {
        await this.database.table<DataEnvelope, string>('outbox').put(dataEnvelopeSchema.parse(next), id);
      } else {
        await this.database.outbox.delete(id);
      }

      current();
    });
  }

  async enqueue(
    id: string,
    value: PendingWrite,
    expected?: ReplicaPin,
    {
      current: authorize,
      replaceDraft,
      localDraft,
    }: {
      current?: () => void;
      replaceDraft?: string;
      localDraft?: { key: string; envelope: DataEnvelope };
    } = {},
  ): Promise<void> {
    if (localDraft && !expected) {
      throw new VaultError('writer-sync-required');
    }

    const parsed = syncWriteSchema.safeParse(value);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    await this.transaction(async () => {
      if (expected) {
        const pin = await this.pin(id);

        if (!same(pin, expected)) {
          throw new VaultError('writer-sync-required');
        }

        requireWriteHead(parsed.data, expected);
      }

      const raw = await this.database.outbox.get(id);
      const current = outboxSchema.safeParse(raw);

      if (replaceDraft !== undefined) {
        requireEditableDraft(current.data, parsed.data, replaceDraft);
      } else if (
        raw !== undefined &&
        (!current.success || JSON.stringify(current.data.value) !== JSON.stringify(parsed.data))
      ) {
        throw new VaultError('revision-conflict');
      }

      if (authorize || replaceDraft !== undefined) {
        const { envelope, expectedRevision } = parsed.data;
        const [pin, revision] = await Promise.all([this.pin(id), this.revision(id, envelope.context.objectId)]);

        authorize?.();
        requireWriteHead(parsed.data, pin);

        if (revision !== expectedRevision) {
          throw new VaultError('revision-conflict');
        }
      }

      const entry =
        current.success && replaceDraft === undefined ? current.data : { value: parsed.data, seen: false, draft: true };

      if (localDraft) {
        await this.consumeLocalDraft(localDraft, raw, authorize);
      }

      await this.database.outbox.put(entry, id);

      authorize?.();
    });
  }

  async acknowledged(id: string, operationId: string): Promise<void> {
    await this.transaction(async () => {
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

      await this.database.outbox.delete(id);
    });
  }

  async resolve(id: string, operationId: string, replacement: PendingWrite | null, automatic = false): Promise<void> {
    const parsed = replacement === null ? null : syncWriteSchema.safeParse(replacement);

    if (parsed && !parsed.success) {
      throw new VaultError('corrupt');
    }

    await this.transaction(async () => {
      const raw = await this.database.outbox.get(id);
      const pending = outboxSchema.safeParse(raw);

      if (
        !pending.success ||
        pending.data.value.operationId !== operationId ||
        (automatic && pending.data.needsRebase)
      ) {
        throw new VaultError('revision-conflict');
      }

      if (!parsed) {
        await this.database.outbox.delete(id);

        return;
      }

      if (!parsed.success) {
        throw new VaultError('corrupt');
      }

      const value = parsed.data;

      requireSameOperationTarget(pending.data.value, value, operationId);

      const pinned = await this.database.pins.get(id);
      const pin = pinned === undefined ? initial() : pinSchema.safeParse(pinned).data;

      requireWriteHead(value, pin);
      const revision = await this.revision(id, value.envelope.context.objectId);

      if (value.expectedRevision !== revision) {
        throw new VaultError('revision-conflict');
      }

      await this.database.outbox.put({ value, seen: false }, id);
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
          await this.database.outbox.put({ ...pending.data, seen: false, needsRebase: true }, id);
        }
      } else if (
        pending.success &&
        events.some(
          (event) => serializeDataEnvelope(event.envelope) === serializeDataEnvelope(pending.data.value.envelope),
        )
      ) {
        const { needsRebase: _needsRebase, ...entry } = pending.data;

        await this.database.outbox.put({ ...entry, seen: true }, id);
      }

      await this.storeEvents(id, events);

      await this.database.pins.put(parsed.data, id);

      replacement?.signal.throwIfAborted();
    });
  }

  close(): void {
    this.database.close();
  }

  private async consumeLocalDraft(
    draft: { key: string; envelope: DataEnvelope },
    pending: unknown,
    current?: () => void,
  ): Promise<void> {
    const stored = await this.localDraft(draft.key);

    current?.();

    if (pending !== undefined || !this.sameDraft(stored, draft.envelope)) {
      throw new VaultError('revision-conflict');
    }

    await this.database.outbox.delete(this.draftKey(draft.key));
  }

  private draftKey(key: string): string {
    return JSON.stringify(['local-draft', key]);
  }

  private sameDraft(left?: DataEnvelope, right?: DataEnvelope): boolean {
    return (left && serializeDataEnvelope(left)) === (right && serializeDataEnvelope(right));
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

  private transaction(work: () => Promise<void>): Promise<void> {
    return this.runTransaction('rw', work);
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

function requireEditableDraft(
  pending: z.infer<typeof outboxSchema> | undefined,
  replacement: PendingWrite,
  operationId: string,
): void {
  // Legacy and claimed operations may already have reached the server.
  if (
    !pending?.draft ||
    pending.seen ||
    pending.needsRebase ||
    pending.value.operationId !== operationId ||
    pending.value.expectedRevision !== replacement.expectedRevision
  ) {
    throw new VaultError('revision-conflict');
  }

  requireSameOperationTarget(pending.value, replacement, operationId);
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

function requireSameOperationTarget(pending: PendingWrite, value: PendingWrite, operationId: string): void {
  const before = pending.envelope.context;
  const after = value.envelope.context;

  if (
    value.operationId === operationId ||
    before.objectId !== after.objectId ||
    JSON.stringify(before.target) !== JSON.stringify(after.target) ||
    before.key.product !== after.key.product ||
    before.key.domain !== after.key.domain ||
    JSON.stringify(before.key.scope) !== JSON.stringify(after.key.scope)
  ) {
    throw new VaultError('revision-conflict');
  }
}

function requireWriteHead(value: PendingWrite, pin: ReplicaPin | undefined): void {
  if (
    value.head.cursor !== pin?.cursor ||
    value.head.checkpoint !== pin.checkpoint ||
    value.envelope.context.previousCheckpoint !== pin.checkpoint ||
    value.envelope.context.key.generation !== pin.generation ||
    value.authorization.epoch !== pin.epoch ||
    value.envelope.context.revision !== value.expectedRevision + 1
  ) {
    throw new VaultError('revision-conflict');
  }
}
