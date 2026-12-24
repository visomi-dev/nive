import { vaultSchema } from '@visomi-stack/backend-db';
import {
  syncActivityBody,
  syncActivityRequestSchema,
  type DeviceAction,
  type SyncPublishProof,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, gt, lte } from 'drizzle-orm';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';

import type { BackupPayloads } from './backup-payload';
import { authorizeSyncDevice } from './sync-device';
import { syncStreamPosition } from './sync-state';
import type { VaultAccess } from './vault-access';

const { opaqueEvents: events, opaqueStreams: streams, syncPublishProofs: proofs } = vaultSchema;

type Stream = Pick<typeof streams.$inferSelect, 'tenantId' | 'scopeId' | 'domain'>;

export async function storeSyncPublishProof(
  context: ScopeAccess,
  stream: Stream,
  cursor: number,
  {
    key,
    deviceId,
    epoch,
    operationId,
    signature,
    protocol,
    count,
    localAgent,
  }: SyncPublishProof & Pick<DeviceAction, 'key'>,
) {
  if (
    stream.domain === 'private-resources' &&
    key.scope.kind === 'resource' &&
    context.tenant.vaultKind === 'personal'
  ) {
    await context.tx.insert(proofs).values({
      ...stream,
      cursor,
      deviceId,
      epoch,
      operationId,
      signature,
      protocol,
      count,
      localAgent,
    });
  }
}

export async function readSyncActivity(
  { access, vault, payloads }: { access: Access; vault: VaultAccess; payloads: BackupPayloads },
  actor: SessionActor,
  target: unknown,
  domain: string,
  { raw, csrf }: { raw: unknown; csrf?: string },
) {
  if (domain !== 'private-resources' || !csrf) {
    throw new HttpError(403, 'scope_access_denied');
  }

  const request = input(syncActivityRequestSchema, raw);
  const policy = vault.policy(domain);
  const authorize = (context: ScopeAccess) => {
    if (context.tenant.vaultKind !== 'personal') {
      throw new HttpError(403, 'scope_access_denied');
    }

    return authorizeSyncDevice(vault, context, policy, {
      authorization: request.authorization,
      body: syncActivityBody(request, csrf),
    });
  };

  const selection = await access.withScope(actor, target, 'read', async (context) => {
    await authorize(context);

    const [stream] = await context.tx
      .select(syncStreamPosition)
      .from(streams)
      .where(inStream(streams, context, domain));
    const floor = { cursor: stream?.floorCursor ?? 0, checkpoint: stream?.floorCheckpoint ?? null };
    const after = request.after ?? floor.cursor;
    const through = request.through.cursor;

    if (after < floor.cursor || through < after || through > (stream?.cursor ?? 0)) {
      throw new HttpError(409, 'sync_checkpoint_conflict');
    }

    if (request.after === null && after === through) {
      return { scope: context.scope, floor, selected: null };
    }

    const candidates = await context.tx
      .select({
        cursor: events.cursor,
        checkpoint: events.checkpoint,
        previousCheckpoint: events.previousCheckpoint,
        envelope: events.envelope,
        bytes: events.bytes,
        createdAt: events.createdAt,
        proof: {
          deviceId: proofs.deviceId,
          epoch: proofs.epoch,
          operationId: proofs.operationId,
          signature: proofs.signature,
          protocol: proofs.protocol,
          count: proofs.count,
          localAgent: proofs.localAgent,
        },
      })
      .from(events)
      .leftJoin(proofs, and(inStream(proofs, context, domain), eq(proofs.cursor, events.cursor)))
      .where(and(inStream(events, context, domain), gt(events.cursor, after), lte(events.cursor, through)))
      .orderBy(asc(events.cursor))
      .limit(25);
    let bytes = 0;
    const selected = candidates.filter((event) => {
      bytes += event.bytes;

      return bytes <= 2_097_152;
    });

    return { scope: context.scope, floor, selected };
  });
  const { scope, floor, selected } = selection;

  if (!selected) {
    return { floor, events: null };
  }

  const page = await Promise.all(
    selected.map(async ({ createdAt, envelope, bytes, ...event }) => {
      const opened = await payloads.read(scope, envelope, bytes);

      return { ...event, envelope: opened, committedAt: createdAt.toISOString() };
    }),
  );

  if (scope.objectBackup) {
    // Check the reader again after external object fetches, including when its account was removed.
    await access.withScope(actor, target, 'read', authorize);
  }

  return { floor, events: page };
}

function inStream(table: typeof streams | typeof events | typeof proofs, context: ScopeAccess, domain: string) {
  return and(
    eq(table.tenantId, context.target.tenantId),
    eq(table.scopeId, context.scope.id),
    eq(table.domain, domain),
  );
}
