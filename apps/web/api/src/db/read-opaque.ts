import { vaultSchema } from '@visomi-stack/backend-db';
import type { RealtimePublisher } from '@visomi-stack/backend-shared';
import {
  reportedJobKeyReaderVersion,
  syncProtocol,
  syncReadBody,
  syncReadSchema,
  type DataEnvelope,
  type SyncCapacity,
  type SyncHead,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, gt } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';

import type { BackupPayloads } from './backup-payload';
import {
  acceptJobKeyReaderReport,
  liveJobKeyCandidates,
  requireReaderForJobKeys,
  requireReaderForLiveJobKeys,
} from './job-key-readers';
import { authorizeSyncDevice, recognizeRuntimeDevice } from './sync-device';
import { syncStreamPosition, type SyncStateCheckpoints } from './sync-state';
import type { PrivatePolicy, VaultAccess } from './vault-access';

const { opaqueEvents: events, opaqueStreams: streams } = vaultSchema;

type ReadServices = {
  access: Access;
  vault: VaultAccess;
  payloads: BackupPayloads;
  checkpoints: SyncStateCheckpoints;
  notifyPairing?: RealtimePublisher['notifyVaultPairing'];
  requireCapacity: (context: ScopeAccess, policy: PrivatePolicy, capacity: SyncCapacity) => Promise<void>;
};

export async function readOpaque(
  { access, vault, payloads, checkpoints, notifyPairing, requireCapacity }: ReadServices,
  actor: SessionActor,
  target: unknown,
  domain: string,
  { raw, csrf }: { raw: unknown; csrf?: string },
) {
  const value = input(syncReadSchema, raw);

  if ('protocols' in value && !value.protocols.includes(syncProtocol)) {
    throw new HttpError(400, 'sync_protocol_unsupported');
  }

  const protocol = syncProtocol;
  const policy = vault.policy(domain);
  const readerVersion = reportedJobKeyReaderVersion(value);

  const authorize = (context: ScopeAccess) =>
    authorizeSyncDevice(vault, context, policy, {
      authorization: csrf ? value.authorization : undefined,
      body: syncReadBody(value, csrf ?? ''),
    });

  const select = async (
    context: ScopeAccess,
    { registry, writer, key, target: authorizedTarget }: Awaited<ReturnType<typeof authorize>>,
    needsReader: boolean,
  ) => {
    const personal = context.tenant.vaultKind === 'personal';

    if (context.scope.objectBackup) {
      payloads.requireObjects();
    }

    const [stream] = await context.tx
      .select(syncStreamPosition)
      .from(streams)
      .where(opaqueStreamPredicate(streams, context, domain));
    const head = stream ? { cursor: stream.cursor, checkpoint: stream.checkpoint } : { cursor: 0, checkpoint: null };
    const liveCandidates = await (needsReader && stream ? liveJobKeyCandidates(context, domain) : []);

    if (value.capacity) {
      if (value.head.cursor !== head.cursor || value.head.checkpoint !== head.checkpoint) {
        throw new HttpError(409, 'revision_conflict');
      }

      await requireCapacity(context, policy, value.capacity);
    }

    if (value.signedState && stream && value.head.cursor < stream.floorCursor) {
      const recovery = await checkpoints.read(context, key, authorizedTarget, stream, writer.id);

      return { recovery, scope: context.scope, personal, needsReader, liveCandidates };
    }

    await requireAnchor(context, domain, value.head, head, stream);

    const candidates = await context.tx
      .select({
        cursor: events.cursor,
        checkpoint: events.checkpoint,
        previousCheckpoint: events.previousCheckpoint,
        envelope: events.envelope,
        bytes: events.bytes,
      })
      .from(events)
      .where(and(opaqueStreamPredicate(events, context, domain), gt(events.cursor, value.head.cursor)))
      .orderBy(asc(events.cursor))
      .limit(value.limit);
    let bytes = 0;
    const selected = candidates.filter((item) => {
      bytes += item.bytes;

      return bytes <= 2_097_152;
    });

    const checkpointRequest =
      value.signedState && registry.phase === 'ready' && checkpoints.wanted(context, policy, registry.epoch, stream);
    const checkpointRequested = await checkpointRequest;

    return {
      scope: context.scope,
      registry,
      head,
      selected,
      writer,
      checkpointRequested,
      personal,
      needsReader,
      liveCandidates,
    };
  };

  const selection = await access.withScope(actor, target, 'read', async (context) => {
    const device = await authorize(context);
    const needsReader = await acceptJobKeyReaderReport(context, device.key, device.writer.id, {
      current: device.jobKeyReaderVersion,
      offered: readerVersion,
    });

    // The report is verified even when the read-only selection fails, for example on a stale head.
    return select(context, device, needsReader).catch((error: unknown) => ({ error }));
  });

  if ('error' in selection) {
    throw selection.error;
  }

  const { needsReader, liveCandidates } = selection;
  const requireSupportedContent = (items: readonly { envelope: DataEnvelope | null }[]) => {
    if (needsReader) {
      requireReaderForJobKeys(items.map(({ envelope }) => envelope));
    }
  };

  await requireReaderForLiveJobKeys(payloads, selection.scope, liveCandidates);

  if (selection.recovery) {
    const { scope, recovery, personal } = selection;
    const { proof, objectUnits } = recovery;

    if (!objectUnits) {
      requireSupportedContent(recovery.units);

      return { protocol, floor: recovery.floor, proof, units: recovery.units };
    }

    const recoveredUnits = await checkpoints.open(scope, objectUnits, personal);

    requireSupportedContent(recoveredUnits);

    const floor = await access.withScope(actor, target, 'read', async (context) => {
      const { key, writer, target: authorizedTarget } = await authorize(context);

      return checkpoints.recheck(context, key, authorizedTarget, writer.id, recovery);
    });

    return { protocol, floor, proof, units: recoveredUnits };
  }

  const { scope, registry, head, selected, writer, checkpointRequested, personal } = selection;

  const page = await Promise.all(
    selected.map(async ({ bytes: eventBytes, envelope, ...event }) => {
      const opened = await payloads.read(scope, envelope, eventBytes, personal);

      return { ...event, envelope: opened };
    }),
  );

  requireSupportedContent(page);

  if (scope.objectBackup) {
    // A revocation that commits during the fetch must take effect before ciphertext is returned.
    const recognized = await access.withScope(actor, target, 'read', async (context) => {
      const { key, writer: signedDevice, localAgent } = await authorize(context);

      return actor.principal.method === 'local-agent' && !localAgent
        ? recognizeRuntimeDevice(context, key, signedDevice.id)
        : false;
    });

    if (recognized) {
      void notifyPairing?.(actor.principal.id).catch(() => undefined);
    }
  }

  const cursor = page.at(-1)?.cursor ?? value.head.cursor;

  return {
    protocol,
    generation: registry.generation,
    epoch: registry.epoch,
    phase: registry.phase,
    head,
    events: page,
    more: cursor < head.cursor,
    ...(value.writerState && { writerAccepted: writer.accepted }),
    ...(checkpointRequested && { checkpointRequested: true as const }),
  };
}

async function requireAnchor(
  context: ScopeAccess,
  domain: string,
  requested: SyncHead,
  current: SyncHead,
  stream?: { floorCursor: number; floorCheckpoint: string | null },
) {
  if (requested.cursor > current.cursor) {
    throw new HttpError(409, 'sync_rollback_detected');
  }

  const floor = stream?.floorCursor ?? 0;

  if (requested.cursor < floor) {
    throw new HttpError(409, 'sync_history_expired');
  }

  if (floor > 0 && requested.cursor === floor) {
    if (requested.checkpoint !== stream?.floorCheckpoint) {
      throw new HttpError(409, 'sync_checkpoint_conflict');
    }

    return;
  }

  if (requested.cursor === 0) {
    return;
  }

  const [anchor] = await context.tx
    .select({ checkpoint: events.checkpoint })
    .from(events)
    .where(and(opaqueStreamPredicate(events, context, domain), eq(events.cursor, requested.cursor)));

  if (anchor?.checkpoint !== requested.checkpoint) {
    throw new HttpError(409, 'sync_checkpoint_conflict');
  }
}

export function opaqueStreamPredicate(
  table: { tenantId: AnyPgColumn; scopeId: AnyPgColumn; domain: AnyPgColumn },
  context: ScopeAccess,
  domain: string,
) {
  return and(
    eq(table.tenantId, context.target.tenantId),
    eq(table.scopeId, context.scope.id),
    eq(table.domain, domain),
  );
}
