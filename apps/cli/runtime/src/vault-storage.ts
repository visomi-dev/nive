import { constants } from 'node:fs';
import { open, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  dataEnvelopeSchema,
  deviceActionSchema,
  localEncryptionLimit,
  type EncryptionReservation,
  keyDomainId,
  membershipPinSchema,
  membershipRecordSchema,
  deviceProofSchema,
  signingPinSchema,
  maxSyncBatchWrites,
  serializeDataEnvelope,
  syncPendingWriteSchema,
  syncWriteMembers,
  syncHeadSchema,
  syncStateUnit,
  syncStateUnitSchema,
  syncWriteSchema,
  VaultError,
  wrappedKeySchema,
  wrappingContextSchema,
  type DataEnvelope,
  type SyncEvent,
  type SyncStateUnit,
  type VaultStorage,
  type WrappedKey,
} from '@visomi-stack/shared-db';
import {
  batchProvenUnpublished,
  observePendingWrite,
  outboxVersion,
  recoverPendingWrite,
  replicaId,
  requirePendingWriteHead,
  requireSameWriteTargets,
  type PendingWrite,
  type ReplicaPin,
  type ReplicaStorage,
} from '@visomi-stack/web-frontend-db';
import { z } from 'zod';

import { isPrivateFile, syncDirectory, writePrivateFile } from './private-path';
import { persistedBatchNotice, type BatchNotice } from './vault-outbox';

type ReplicaWriteOptions = NonNullable<Parameters<ReplicaStorage['enqueue']>[3]>;
type ReplicaReplacement = Parameters<ReplicaStorage['commit']>[4];

const pinSchema = syncHeadSchema.extend({
  generation: z.number().int().positive(),
  epoch: z.number().int().positive(),
});
const enrollment = z.strictObject({
  binding: wrappingContextSchema,
  anchor: membershipPinSchema,
  initializing: z.strictObject({ primary: membershipRecordSchema, recovery: membershipRecordSchema }).optional(),
  joining: z.strictObject({ proof: deviceProofSchema, signer: signingPinSchema, r2: z.string() }).optional(),
});
const singleOutbox = z.strictObject({
  write: syncWriteSchema,
  seen: z.boolean(),
  needsRebase: z.literal(true).optional(),
});
const runtimeOutbox = singleOutbox.extend({
  version: z.literal(outboxVersion),
  write: syncPendingWriteSchema,
  observed: z.number().int().min(0).max(maxSyncBatchWrites).optional(),
});
const legacyOutbox = singleOutbox
  .extend({
    write: syncWriteSchema.extend({ authorization: deviceActionSchema.omit({ target: true }) }),
  })
  .transform(({ write, seen }): z.output<typeof runtimeOutbox> => ({
    version: outboxVersion,
    write: { ...write, authorization: { ...write.authorization, target: write.envelope.context.target } },
    seen,
    needsRebase: true as const,
  }));
const objectFence = syncStateUnitSchema.extend({ envelope: z.null() });

export const pinWrappingSchema = z.enum(['pin-only-v1', 'keychain-v2']);
export type PinWrapping = z.infer<typeof pinWrappingSchema>;

const snapshot = z.strictObject({
  pinWrapping: pinWrappingSchema.optional(),
  version: z.literal(1),
  revoked: z.boolean(),
  enrollment: enrollment.optional(),
  keys: z.record(
    z.string(),
    z.strictObject({ envelope: wrappedKeySchema, used: z.number().int().min(0).max(1_048_576) }),
  ),
  units: z.record(z.string(), dataEnvelopeSchema),
  objects: z.record(z.string(), z.union([dataEnvelopeSchema, objectFence])),
  pin: pinSchema,
  discardedBatch: persistedBatchNotice.optional(),
  outbox: z
    .union([
      runtimeOutbox,
      singleOutbox.transform((entry): z.output<typeof runtimeOutbox> => ({ ...entry, version: outboxVersion })),
      legacyOutbox,
    ])
    .optional(),
});

type Snapshot = z.infer<typeof snapshot>;
export type Enrollment = z.infer<typeof enrollment>;
const initial = (): Snapshot => ({
  version: 1,
  revoked: false,
  keys: {},
  units: {},
  objects: {},
  pin: { cursor: 0, checkpoint: null, generation: 1, epoch: 1 },
});

export async function localHouseholdScope(directory: string, requested?: string) {
  if (requested) {
    return z.uuid().parse(requested).toLowerCase();
  }

  const scopes = new Set<string>();

  const files = await readdir(directory);

  for (const name of files) {
    const id = /^household-(.*)\.json$/.exec(name)?.[1];

    if (z.uuid().safeParse(id).success) {
      scopes.add(id!);
    }
  }

  if (scopes.size > 1) {
    throw new Error('household_scope_required');
  }

  return scopes.values().next().value;
}

async function readSnapshot(path: string): Promise<Snapshot> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return undefined;
      }

      throw error;
    },
  );

  if (!file) {
    return initial();
  }

  try {
    const info = await file.stat();

    const privateFile = await isPrivateFile(path, info);

    if (!privateFile || info.size > 70_000_000) {
      throw new VaultError('corrupt');
    }

    const contents = await file.readFile('utf8');

    return snapshot.parse(JSON.parse(contents));
  } catch {
    throw new VaultError('corrupt');
  } finally {
    await file.close();
  }
}

/** A single socket owner writes one atomically replaced ciphertext snapshot. */
export class FileVaultStorage implements VaultStorage, ReplicaStorage {
  private tail = Promise.resolve();

  private constructor(
    private readonly path: string,
    private state: Snapshot,
    readonly household: boolean,
  ) {}

  static async open(directory: string, householdScope?: string): Promise<FileVaultStorage> {
    const scopeId = householdScope === undefined ? undefined : z.uuid().parse(householdScope);
    const path = join(directory, scopeId ? `household-${scopeId}.json` : 'vault.json');
    const state = await readSnapshot(path);
    const scope = state.enrollment?.binding.key.scope;

    if (scopeId && scope && (scope.kind !== 'resource' || scope.resourceId !== scopeId || scope.groupId !== null)) {
      throw new VaultError('corrupt');
    }

    return new FileVaultStorage(path, state, Boolean(scopeId));
  }

  get revoked(): boolean {
    return this.state.revoked;
  }

  get enrollment(): Enrollment | undefined {
    return structuredClone(this.state.enrollment);
  }

  get pinWrapping(): PinWrapping | undefined {
    return this.state.pinWrapping;
  }

  setPinWrapping(mode: PinWrapping, rewrap?: (envelope: WrappedKey) => Promise<WrappedKey>): Promise<void> {
    return this.change(async (state) => {
      if (state.pinWrapping === 'keychain-v2') {
        throw new VaultError('revision-conflict');
      }

      if (rewrap) {
        for (const row of Object.values(state.keys)) {
          const envelope = await rewrap(row.envelope);

          row.envelope = wrappedKeySchema.parse(envelope);
        }
      }

      state.pinWrapping = mode;
    });
  }

  setEnrollment(value: Enrollment): Promise<void> {
    return this.change((state) => {
      state.enrollment = enrollment.parse(value);
      state.revoked = false;
    });
  }

  reset(revoked = false): Promise<void> {
    return this.change((state) => {
      Object.assign(state, initial(), { revoked, enrollment: undefined, outbox: undefined, pinWrapping: undefined });
    });
  }

  async getKey(id: string): Promise<WrappedKey | undefined> {
    const row = this.state.keys[id];

    if (row && keyDomainId(row.envelope.context.ownerId, row.envelope.context.key) !== id) {
      throw new VaultError('corrupt');
    }

    return structuredClone(row?.envelope);
  }

  putKey(id: string, envelope: WrappedKey, exhausted = false): Promise<void> {
    return this.change((state) => {
      const parsed = wrappedKeySchema.parse(envelope);

      if (state.keys[id] || keyDomainId(parsed.context.ownerId, parsed.context.key) !== id) {
        throw new VaultError('revision-conflict');
      }

      state.keys[id] = { envelope: parsed, used: exhausted ? 1_048_576 : 0 };
    });
  }

  async reconcileEncryption(id: string, floor: number): Promise<number> {
    let used = 0;

    await this.change((state) => {
      const row = state.keys[id];

      if (!row || !Number.isSafeInteger(floor) || floor < 0) {
        throw new VaultError('writer-sync-required');
      }

      row.used = used = Math.min(localEncryptionLimit, Math.max(row.used, floor));
    });

    return used;
  }

  reserveEncryption(id: string, limit: number, reservation?: EncryptionReservation): Promise<void> {
    return this.change((state) => {
      const row = state.keys[id];

      if (!row || !Number.isInteger(limit) || limit > 1_048_576 || row.used >= limit) {
        throw new VaultError('quota');
      }

      if (reservation && row.used < reservation.minimum) {
        throw new VaultError('writer-sync-required');
      }

      row.used++;
      reservation?.reserved(row.used);
    });
  }

  async getUnit(id: string): Promise<DataEnvelope | undefined> {
    return structuredClone(this.state.units[id]);
  }

  putUnit(id: string, revision: number, envelope: DataEnvelope): Promise<void> {
    return this.change((state) => storeUnit(state.units, id, envelope, revision));
  }

  deleteKey(id: string): Promise<void> {
    return this.change((state) => {
      delete state.keys[id];
    });
  }

  restore(
    key: { id: string; envelope: WrappedKey },
    units: readonly { id: string; envelope: DataEnvelope }[],
  ): Promise<void> {
    return this.change((state) => {
      if (state.keys[key.id] || units.some(({ id }) => state.units[id])) {
        throw new VaultError('revision-conflict');
      }

      state.keys[key.id] = { envelope: wrappedKeySchema.parse(key.envelope), used: 1_048_576 };
      for (const { id, envelope } of units) {
        state.units[id] = dataEnvelopeSchema.parse(envelope);
      }
    });
  }

  async pin(id: string): Promise<ReplicaPin> {
    this.requireReplica(id);

    return { ...this.state.pin };
  }

  async unit(id: string, objectId: string): Promise<DataEnvelope | undefined> {
    this.requireReplica(id);

    const object = this.state.objects[objectId];

    return object && 'context' in object ? structuredClone(object) : undefined;
  }

  async pending(id: string): Promise<PendingWrite | undefined> {
    this.requireReplica(id);

    return structuredClone(this.state.outbox?.write);
  }

  get batchNotice(): Readonly<BatchNotice> | undefined {
    return this.state.discardedBatch;
  }

  acknowledgeDiscardedBatch(operationId: string): Promise<void> {
    return this.change((state) => {
      state.discardedBatch = state.discardedBatch?.operationId === operationId ? undefined : state.discardedBatch;
    });
  }

  async revision(id: string, objectId: string): Promise<number> {
    this.requireReplica(id);

    return objectState(this.state.objects[objectId])?.revision ?? 0;
  }

  async snapshot(id: string, expected: ReplicaPin): Promise<SyncStateUnit[]> {
    this.requireReplica(id);
    requirePin(this.state.pin, expected);

    return structuredClone(
      Object.keys(this.state.objects)
        .sort()
        .map((key) => objectState(this.state.objects[key])!),
    );
  }

  async requiresRebase(id: string, operationId: string): Promise<boolean> {
    this.requireReplica(id);

    return this.state.outbox?.write.operationId === operationId && this.state.outbox.needsRebase === true;
  }

  enqueue(
    id: string,
    value: PendingWrite,
    expected?: ReplicaPin,
    { current }: ReplicaWriteOptions = {},
  ): Promise<void> {
    this.requireReplica(id);

    return this.change((state) => {
      current?.();

      if (
        expected &&
        (expected.cursor !== state.pin.cursor ||
          expected.checkpoint !== state.pin.checkpoint ||
          expected.generation !== state.pin.generation ||
          expected.epoch !== state.pin.epoch)
      ) {
        throw new VaultError('writer-sync-required');
      }

      const write = syncPendingWriteSchema.parse(value);
      const existing = state.outbox;

      if (existing && JSON.stringify(existing.write) !== JSON.stringify(write)) {
        throw new VaultError('revision-conflict');
      }

      requireWriteHead(state, write);
      state.outbox = existing ?? { version: outboxVersion, write, seen: false };
    });
  }

  acknowledged(id: string, operationId: string): Promise<void> {
    this.requireReplica(id);

    return this.change((state) => {
      if (state.outbox?.write.operationId !== operationId || !state.outbox.seen) {
        throw new VaultError('revision-conflict');
      }

      delete state.outbox;
    });
  }

  resolve(id: string, operationId: string, replacement: PendingWrite | null, automatic = false): Promise<void> {
    this.requireReplica(id);

    return this.change((state) => {
      const entry = state.outbox;

      if (entry?.write.operationId !== operationId || (automatic && entry.needsRebase)) {
        throw new VaultError('revision-conflict');
      }

      const pending = entry.write;

      if (!replacement) {
        if (pending.protocol === 2 && !entry.seen) {
          const unpublished = batchProvenUnpublished(pending, entry, state.pin.cursor);

          state.discardedBatch = { operationId, code: unpublished ? 'sync_batch_discarded' : 'sync_batch_unknown' };
        }

        delete state.outbox;

        return;
      }

      const write = syncPendingWriteSchema.parse(replacement);

      requireSameWriteTargets(pending, write);
      requireWriteHead(state, write);
      state.outbox = { version: outboxVersion, write, seen: false };
    });
  }

  commit(
    id: string,
    expected: ReplicaPin,
    next: ReplicaPin,
    events: readonly SyncEvent[],
    replacement?: ReplicaReplacement,
  ): Promise<void> {
    this.requireReplica(id);

    return this.change((state) => {
      requirePin(state.pin, expected);
      replacement?.signal.throwIfAborted();

      const pending = state.outbox;

      if (replacement) {
        installSnapshot(state, replacement.units);

        if (pending) {
          Object.assign(pending, recoverPendingWrite(pending.write, pending, replacement.units, events));
        }
      }

      for (const event of events) {
        const envelope = dataEnvelopeSchema.parse(event.envelope);
        const { objectId, revision, key } = envelope.context;
        const previous = objectState(state.objects[objectId]);

        if (revision !== (previous?.revision ?? 0) + 1 || (previous && key.generation < previous.generation)) {
          throw new VaultError('revision-conflict');
        }

        state.objects[objectId] = envelope;
      }

      if (!replacement && pending && !pending.seen) {
        const progress = observePendingWrite(pending.write, events, pending.observed);

        Object.assign(pending, progress);

        if (progress.seen) {
          delete pending.needsRebase;
        }
      }

      state.pin = pinSchema.parse(next);
      replacement?.signal.throwIfAborted();
    });
  }

  close(): void {
    // The adapter retains ciphertext only and keeps no file handles open.
  }

  private requireReplica(id: string) {
    const binding = this.state.enrollment?.binding;

    if (!binding || id !== replicaId(binding.ownerId, binding.key, binding.key.scope)) {
      throw new VaultError('corrupt');
    }
  }

  private change(update: (draft: Snapshot) => void | Promise<void>): Promise<void> {
    const result = this.tail.then(async () => {
      const next = structuredClone(this.state);

      await update(next);

      const pending = next.outbox;
      const contents = JSON.stringify({
        ...next,
        outbox:
          pending?.write.protocol === 1
            ? { write: pending.write, seen: pending.seen, needsRebase: pending.needsRebase }
            : pending,
      });

      if (Buffer.byteLength(contents) > 70_000_000) {
        throw new VaultError('quota');
      }

      const directory = dirname(this.path);
      const temp = join(directory, `.${crypto.randomUUID()}.vault`);

      try {
        await writePrivateFile(temp, contents);

        await rename(temp, this.path);

        this.state = next;

        await syncDirectory(directory);
      } finally {
        await rm(temp, { force: true });
      }
    });

    this.tail = result.catch(() => undefined);

    return result;
  }
}

function requirePin(pin: ReplicaPin, expected: ReplicaPin) {
  if (
    pin.cursor !== expected.cursor ||
    pin.checkpoint !== expected.checkpoint ||
    pin.epoch !== expected.epoch ||
    pin.generation !== expected.generation
  ) {
    throw new VaultError('revision-conflict');
  }
}

function objectState(object: Snapshot['objects'][string] | undefined) {
  return object && ('context' in object ? syncStateUnit(object) : object);
}

function installSnapshot(state: Snapshot, units: readonly SyncStateUnit[]) {
  const incoming = new Map(units.map((unit) => [unit.objectId, unit]));

  for (const object of Object.values(state.objects)) {
    const before = objectState(object)!;
    const after = incoming.get(before.objectId);

    if (
      !after ||
      after.revision < before.revision ||
      after.generation < before.generation ||
      (after.revision === before.revision && !sameSnapshotUnit(before, after))
    ) {
      throw new VaultError('revision-conflict');
    }
  }

  for (const unit of units) {
    state.objects[unit.objectId] = unit.envelope ?? objectFence.parse(unit);
  }
}

function sameSnapshotUnit(before: SyncStateUnit, after: SyncStateUnit) {
  return (
    before.generation === after.generation &&
    (before.envelope && serializeDataEnvelope(before.envelope)) ===
      (after.envelope && serializeDataEnvelope(after.envelope))
  );
}

function storeUnit(units: Record<string, DataEnvelope>, id: string, input: DataEnvelope, revision: number) {
  const envelope = dataEnvelopeSchema.parse(input);
  const old = units[id];

  if (
    (old?.context.revision ?? 0) !== revision ||
    envelope.context.revision !== revision + 1 ||
    (old && old.context.key.generation > envelope.context.key.generation)
  ) {
    throw new VaultError('revision-conflict');
  }

  units[id] = envelope;
}

function requireWriteHead(state: Snapshot, write: PendingWrite) {
  requirePendingWriteHead(write, state.pin);

  for (const { envelope, expectedRevision } of syncWriteMembers(write)) {
    if ((objectState(state.objects[envelope.context.objectId])?.revision ?? 0) !== expectedRevision) {
      throw new VaultError('revision-conflict');
    }
  }
}
