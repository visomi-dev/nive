import {
  scopeTuple,
  serializeDataEnvelope,
  syncWriteMembers,
  VaultError,
  type SyncEvent,
  type SyncPin,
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
