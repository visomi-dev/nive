import {
  dataEnvelopeSchema,
  serializeDataEnvelope,
  syncStateUnit,
  syncWriteMembers,
  VaultError,
  type DataEnvelope,
  type SyncEvent,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';
import {
  observePendingWrite,
  recoverPendingWrite,
  requirePendingWriteHead,
  type PendingWrite,
  type ReplicaPin,
  type ReplicaStorage,
} from '@visomi-stack/web-frontend-db';

import { objectFence, pinSchema, type Snapshot } from './vault-snapshot';

export function requirePin(pin: ReplicaPin, expected: ReplicaPin) {
  if (
    pin.cursor !== expected.cursor ||
    pin.checkpoint !== expected.checkpoint ||
    pin.epoch !== expected.epoch ||
    pin.generation !== expected.generation
  ) {
    throw new VaultError('revision-conflict');
  }
}

export function objectState(object: Snapshot['objects'][string] | undefined) {
  return object && ('context' in object ? syncStateUnit(object) : object);
}

export function installSnapshot(state: Snapshot, units: readonly SyncStateUnit[]) {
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

export function storeUnit(units: Record<string, DataEnvelope>, id: string, input: DataEnvelope, revision: number) {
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

export function requireWriteHead(state: Snapshot, write: PendingWrite) {
  requirePendingWriteHead(write, state.pin);

  for (const { envelope, expectedRevision } of syncWriteMembers(write)) {
    if ((objectState(state.objects[envelope.context.objectId])?.revision ?? 0) !== expectedRevision) {
      throw new VaultError('revision-conflict');
    }
  }
}

export function applyReplicaHistory(
  state: Snapshot,
  next: ReplicaPin,
  events: readonly SyncEvent[],
  replacement?: Parameters<ReplicaStorage['commit']>[4],
) {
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
}
