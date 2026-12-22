import {
  scopeTuple,
  serializeDataEnvelope,
  syncWriteMembers,
  VaultError,
  type SyncEvent,
  type SyncPin,
  type SyncStateUnit,
} from '@visomi-stack/shared-db';

import type { PendingWrite } from './replica';

export const outboxVersion = 2;

export function observePendingWrite(value: PendingWrite, events: readonly SyncEvent[], observed = 0) {
  const members = syncWriteMembers(value);

  for (const { cursor, envelope } of events) {
    const member = members[observed];

    if (
      member &&
      cursor === value.head.cursor + observed + 1 &&
      serializeDataEnvelope(member.envelope) === serializeDataEnvelope(envelope)
    ) {
      observed++;
    }
  }

  return { observed, seen: observed === members.length };
}

function observeRecoveredBatch(
  value: Extract<PendingWrite, { protocol: 2 }>,
  units: readonly SyncStateUnit[],
): boolean {
  const byId = new Map(units.map((unit) => [unit.objectId, unit]));

  return value.writes.every(({ envelope }) => {
    const { objectId, revision, key, kind } = envelope.context;
    const unit = byId.get(objectId);

    if (unit?.revision !== revision || unit.generation !== key.generation) {
      return false;
    }

    return unit.envelope
      ? serializeDataEnvelope(unit.envelope) === serializeDataEnvelope(envelope)
      : kind === 'tombstone';
  });
}

export function recoverPendingWrite(
  value: PendingWrite,
  entry: { seen: boolean; observed?: number },
  units: readonly SyncStateUnit[],
  events: readonly SyncEvent[],
) {
  if (value.protocol === 1) {
    return { observed: 0, seen: false, needsRebase: true as const };
  }

  const progress = observePendingWrite(value, events, entry.observed);
  const seen = entry.seen || progress.seen || observeRecoveredBatch(value, units);

  return { ...progress, seen, needsRebase: seen ? undefined : (true as const) };
}

export function batchProvenUnpublished(
  value: PendingWrite,
  entry: { seen: boolean; needsRebase?: true; observed?: number },
  cursor: number,
): boolean {
  // With uninterrupted history, passing the next required position without a match rules out the batch.
  return !entry.seen && !entry.needsRebase && cursor > value.head.cursor + (entry.observed ?? 0);
}

export function requireSameWriteTargets(prior: PendingWrite, next: PendingWrite): void {
  const targets = (value: PendingWrite) =>
    syncWriteMembers(value)
      .map(({ envelope: { context } }) =>
        JSON.stringify([
          context.objectId,
          context.key.product,
          context.key.domain,
          scopeTuple(context.key.scope),
          scopeTuple(context.target),
        ]),
      )
      .sort();

  if (prior.operationId === next.operationId || JSON.stringify(targets(prior)) !== JSON.stringify(targets(next))) {
    throw new VaultError('revision-conflict');
  }
}

export function requirePendingWriteHead(value: PendingWrite, pin?: SyncPin): void {
  const members = syncWriteMembers(value);

  if (
    value.head.cursor !== pin?.cursor ||
    value.head.checkpoint !== pin.checkpoint ||
    members[0].envelope.context.previousCheckpoint !== pin.checkpoint ||
    value.authorization.epoch !== pin.epoch ||
    members.some(
      ({ envelope, expectedRevision }) =>
        envelope.context.key.generation !== pin.generation || envelope.context.revision !== expectedRevision + 1,
    )
  ) {
    throw new VaultError('revision-conflict');
  }
}
