import { z } from 'zod';

import { encodedBytes, protocolIdSchema } from './crypto-contract';
import { deviceActionMessage, deviceActionSchema } from './device-contract';
import { membershipEnrollmentAt, type MembershipCrypto } from './membership';
import { operationIdSchema } from './operations';
import {
  maxSyncBatchWrites,
  syncBatchBody,
  syncEventSchema,
  syncHeadSchema,
  syncWriteBody,
  type SyncEvent,
  type SyncStateMembership,
} from './sync-contract';

export const syncPublishProofSchema = z.strictObject({
  deviceId: protocolIdSchema,
  epoch: z.number().int().positive().max(2_147_483_647),
  operationId: operationIdSchema,
  signature: encodedBytes(64),
  count: z.number().int().min(1).max(maxSyncBatchWrites),
  protocol: z.union([z.literal(1), z.literal(2)]),
  localAgent: z.boolean(),
});
export type SyncPublishProof = z.infer<typeof syncPublishProofSchema>;

export const syncActivityRequestSchema = z.strictObject({
  through: syncHeadSchema,
  after: z.number().int().min(0).max(2_147_483_647).nullable(),
  authorization: deviceActionSchema,
});
export const syncActivityEventSchema = syncEventSchema.extend({
  proof: syncPublishProofSchema.nullable(),
  committedAt: z.iso.datetime({ precision: 3 }),
});
export const syncActivityPageSchema = z.strictObject({
  floor: syncHeadSchema,
  // An initial read at the floor can have no retained events.
  events: z.array(syncActivityEventSchema).max(25).nullable(),
});
export type SyncActivityEvent = z.infer<typeof syncActivityEventSchema>;
export type SyncActivityPage = z.infer<typeof syncActivityPageSchema>;

const activityPath = /^(?:(?:\/api)?\/vault)?\/tenants\/[^/]+\/scopes\/[^/]+\/domains\/[^/]+\/sync\/activity\/?$/i;

export function isSyncActivityRequest({ method, path }: { method: string; path: string }): boolean {
  return method === 'POST' && activityPath.test(path);
}

export function syncActivityBody(
  { through, after }: Pick<z.infer<typeof syncActivityRequestSchema>, 'through' | 'after'>,
  csrf: string,
) {
  return ['sync-activity', 1, through.cursor, through.checkpoint, after, csrf];
}

/** Verify the original push using consecutive events matched to an independently verified Personal stream head. */
export async function verifySyncPublish(
  { deviceId, epoch, operationId, signature, count, protocol }: SyncPublishProof,
  events: readonly SyncEvent[],
  { head, records }: SyncStateMembership,
  crypto: MembershipCrypto,
): Promise<boolean> {
  const first = events[0];
  const record = records[epoch - 1];
  const signer = membershipEnrollmentAt(records, deviceId, epoch);

  if (
    events.length !== count ||
    !first ||
    (protocol === 1 && count !== 1) ||
    signer?.memberKind !== 'device' ||
    !record ||
    record.payload.change.kind === 'revoke'
  ) {
    return false;
  }

  const generation = record.payload.key.generation;

  if (events.some(({ envelope }) => envelope.context.key.generation !== generation)) {
    return false;
  }

  const base = { cursor: first.cursor - 1, checkpoint: first.previousCheckpoint };
  const writes = events.map(({ envelope }) => ({ expectedRevision: envelope.context.revision - 1, envelope }));
  const body =
    protocol === 1
      ? syncWriteBody({ protocol, operationId, head: base, ...writes[0] })
      : syncBatchBody({ protocol, operationId, head: base, writes });
  const bodyHash = await crypto.digest(JSON.stringify(body));
  const key = { ...head.key, generation };
  const message = deviceActionMessage({
    key,
    target: key.scope,
    deviceId,
    epoch,
    operationId,
    action: 'sync',
    bodyHash,
  });

  return crypto.verify(signer.proof.keys.signing, signature, message);
}
