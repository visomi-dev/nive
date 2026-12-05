import { z } from 'zod';
import {
  dataEnvelopeSchema,
  membershipPinSchema,
  serializeDataEnvelope,
  syncHeadSchema,
  syncWriteSchema,
  VaultError,
  type DataEnvelope,
  type MembershipPin,
  type SyncEvent,
} from '@visomi-stack/shared-db';

import type { PendingWrite, ReplicaPin, ReplicaStorage } from '../sync/replica';

import { ReplicaDatabase, openDatabase, storageError } from './database';

const pinSchema = syncHeadSchema.safeExtend({
  generation: z.number().int().min(1).max(2_147_483_647),
  epoch: z.number().int().min(1).max(2_147_483_647),
});
const outboxSchema = z.strictObject({ value: syncWriteSchema, seen: z.boolean(), draft: z.boolean().optional() });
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

    if (value === undefined) {
      return undefined;
    }

    const result = dataEnvelopeSchema.safeParse(value);

    if (!result.success || result.data.context.objectId !== objectId) {
      throw new VaultError('corrupt');
    }

    return result.data;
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

  async enqueue(id: string, value: PendingWrite, authorize?: () => void, replaceDraft?: string): Promise<void> {
    const parsed = syncWriteSchema.safeParse(value);

    if (!parsed.success) {
      throw new VaultError('corrupt');
    }

    await this.transaction(async () => {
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
        const [pin, unit] = await Promise.all([this.pin(id), this.unit(id, envelope.context.objectId)]);

        authorize?.();
        requireWriteHead(parsed.data, pin);

        if ((unit?.context.revision ?? 0) !== expectedRevision) {
          throw new VaultError('revision-conflict');
        }
      }

      const entry =
        current.success && replaceDraft === undefined ? current.data : { value: parsed.data, seen: false, draft: true };

      await this.database.outbox.put(entry, id);
    });
  }

  async acknowledged(id: string, operationId: string): Promise<void> {
    await this.transaction(async () => {
      const raw = await this.database.outbox.get(id);
      const current = outboxSchema.safeParse(raw);

      if (!current.success || current.data.value.operationId !== operationId || !current.data.seen) {
        throw new VaultError('corrupt');
      }

      await this.database.outbox.delete(id);
    });
  }

  async resolve(id: string, operationId: string, replacement: PendingWrite | null): Promise<void> {
    const parsed = replacement === null ? null : syncWriteSchema.safeParse(replacement);

    if (parsed && !parsed.success) {
      throw new VaultError('corrupt');
    }

    await this.transaction(async () => {
      const raw = await this.database.outbox.get(id);
      const pending = outboxSchema.safeParse(raw);

      if (!pending.success || pending.data.value.operationId !== operationId) {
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

      const unit = await this.database.units.get(JSON.stringify([id, value.envelope.context.objectId]));
      const current = dataEnvelopeSchema.safeParse(unit);

      if (
        (unit !== undefined && !current.success) ||
        value.expectedRevision !== (current.success ? current.data.context.revision : 0)
      ) {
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

  async commit(id: string, expected: ReplicaPin, next: ReplicaPin, events: readonly SyncEvent[]): Promise<void> {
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

      if (
        pending.success &&
        events.some(
          (event) => serializeDataEnvelope(event.envelope) === serializeDataEnvelope(pending.data.value.envelope),
        )
      ) {
        await this.database.outbox.put({ ...pending.data, seen: true }, id);
      }

      await this.storeEvents(id, events);

      await this.database.pins.put(parsed.data, id);
    });
  }

  close(): void {
    this.database.close();
  }

  private async storeEvents(id: string, events: readonly SyncEvent[]): Promise<void> {
    for (const event of events) {
      const envelope = dataEnvelopeSchema.safeParse(event.envelope);

      if (!envelope.success) {
        throw new VaultError('corrupt');
      }

      const key = JSON.stringify([id, envelope.data.context.objectId]);
      const existing = await this.database.units.get(key);
      const stored = dataEnvelopeSchema.safeParse(existing);

      if (
        (existing !== undefined && !stored.success) ||
        envelope.data.context.revision !== (stored.success ? stored.data.context.revision : 0) + 1 ||
        (stored.success && envelope.data.context.key.generation < stored.data.context.key.generation)
      ) {
        throw new VaultError('revision-conflict');
      }

      await this.database.units.put(envelope.data, key);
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

  private async transaction(work: () => Promise<void>): Promise<void> {
    try {
      // Only IndexedDB promises belong here: AEAD and HTTP complete before entering this transaction.
      await this.database.transaction('rw', this.database.pins, this.database.units, this.database.outbox, work);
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
    pending.value.operationId !== operationId ||
    pending.value.expectedRevision !== replacement.expectedRevision
  ) {
    throw new VaultError('revision-conflict');
  }

  requireSameOperationTarget(pending.value, replacement, operationId);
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
