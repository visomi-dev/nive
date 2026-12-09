import { householdLedgerObjectId } from '@nive/household/access';
import { vaultSchema, type BackupObjects } from '@visomi-stack/backend-db';
import type { RealtimePublisher } from '@visomi-stack/backend-shared';
import {
  dataAad,
  selectSyncProtocol,
  serializeDataEnvelope,
  syncNonceBudgetExhausted,
  syncProtocol,
  syncPushRequestSchema,
  syncReadSchema,
  syncReadBody,
  syncCheckpointMessage,
  syncWriteBody,
  type SyncHead,
  type DomainPolicy,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { z } from 'zod';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';

import { publicHash } from './device-proof';
import { keyDevicePredicate, keyPredicate, VaultAccess } from './vault-access';
import { BackupPayloads, type BackupReference } from './backup-payload';
import { authorizeSyncDevice, recognizeRuntimeDevice } from './sync-device';
import { syncStreamPosition, SyncStateCheckpoints } from './sync-state';

const { opaqueUnits: units, opaqueEvents: events, opaqueStreams: streams, opaqueCommands: commands } = vaultSchema;
const generationInvocationLimit = 2 ** 30;

function negotiateSyncProtocol(offered: readonly number[]) {
  const protocol = selectSyncProtocol(offered, syncProtocol);

  if (protocol === undefined) {
    throw new HttpError(400, 'sync_protocol_unsupported');
  }

  return protocol;
}

/** Bounded ciphertext transport with append-only cursors and scope-selected private storage. */
export class OpaqueSync {
  private readonly vault: VaultAccess;
  private readonly payloads: BackupPayloads;

  readonly checkpoints: SyncStateCheckpoints;

  constructor(
    private readonly access: Access,
    objects?: BackupObjects,
    private readonly notifyVault?: RealtimePublisher['notifyVault'],
    private readonly invocationLimit = generationInvocationLimit,
    private readonly notifyPairing?: RealtimePublisher['notifyVaultPairing'],
  ) {
    this.vault = new VaultAccess(access);
    this.payloads = new BackupPayloads(objects);
    this.checkpoints = new SyncStateCheckpoints(access, this.payloads);
  }

  async read(actor: SessionActor, target: unknown, domain: string, raw: unknown, csrf?: string) {
    const value = input(syncReadSchema, raw);
    const protocol = negotiateSyncProtocol('protocols' in value ? value.protocols : [value.protocol]);
    const policy = this.vault.policy(domain);

    const authorize = (context: ScopeAccess) =>
      authorizeSyncDevice(this.vault, context, policy, {
        authorization: csrf ? value.authorization : undefined,
        body: syncReadBody(value, csrf ?? ''),
      });

    const selection = await this.access.withScope(actor, target, 'read', async (context) => {
      const { registry, writer, key, target: authorizedTarget } = await authorize(context);

      if (context.scope.objectBackup) {
        this.payloads.requireObjects();
      }

      const [stream] = await context.tx
        .select(syncStreamPosition)
        .from(streams)
        .where(this.predicate(streams, context, domain));
      const head = stream ? { cursor: stream.cursor, checkpoint: stream.checkpoint } : { cursor: 0, checkpoint: null };

      if (value.signedState && stream && value.head.cursor < stream.floorCursor) {
        const recovery = await this.checkpoints.read(context, key, authorizedTarget, stream, writer.id);

        return { recovery, scope: context.scope };
      }

      await this.anchor(context, domain, value.head, head, stream);

      const candidates = await context.tx
        .select({
          cursor: events.cursor,
          checkpoint: events.checkpoint,
          previousCheckpoint: events.previousCheckpoint,
          envelope: events.envelope,
          bytes: events.bytes,
        })
        .from(events)
        .where(and(this.predicate(events, context, domain), gt(events.cursor, value.head.cursor)))
        .orderBy(asc(events.cursor))
        .limit(value.limit);
      let bytes = 0;
      const selected = candidates.filter((item) => {
        bytes += item.bytes;

        return bytes <= 2_097_152;
      });

      const checkpointRequest =
        value.signedState &&
        registry.phase === 'ready' &&
        this.checkpoints.wanted(context, policy, registry.epoch, stream);
      const checkpointRequested = await checkpointRequest;

      return { scope: context.scope, registry, head, selected, writer, checkpointRequested };
    });

    if (selection.recovery) {
      const { scope, recovery } = selection;
      const { proof, objectUnits } = recovery;

      if (!objectUnits) {
        return { protocol, floor: recovery.floor, proof, units: recovery.units };
      }

      const recoveredUnits = await this.checkpoints.open(scope, objectUnits);
      const floor = await this.access.withScope(actor, target, 'read', async (context) => {
        const { key, writer, target: authorizedTarget } = await authorize(context);

        return this.checkpoints.recheck(context, key, authorizedTarget, writer.id, recovery);
      });

      return { protocol, floor, proof, units: recoveredUnits };
    }

    const { scope, registry, head, selected, writer, checkpointRequested } = selection;

    const page = await Promise.all(
      selected.map(async ({ bytes: eventBytes, envelope, ...event }) => {
        const opened = await this.payloads.read(scope, envelope, eventBytes);

        return { ...event, envelope: opened };
      }),
    );

    if (scope.objectBackup) {
      // A revocation that commits during the fetch must take effect before ciphertext is returned.
      const recognized = await this.access.withScope(actor, target, 'read', async (context) => {
        const { key, writer: signedDevice, localAgent } = await authorize(context);

        return actor.principal.method === 'local-agent' && !localAgent
          ? recognizeRuntimeDevice(context, key, signedDevice.id)
          : false;
      });

      if (recognized) {
        void this.notifyPairing?.(actor.principal.id).catch(() => undefined);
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

  async write(actor: SessionActor, target: unknown, domain: string, raw: unknown) {
    const value = input(syncPushRequestSchema, raw);
    const protocol = negotiateSyncProtocol(value.protocols ?? [value.protocol]);

    if (protocol !== value.protocol) {
      throw new HttpError(400, 'sync_protocol_mismatch');
    }

    const policy = this.vault.policy(domain);
    const wire = serializeDataEnvelope(value.envelope);
    const bytes = Buffer.byteLength(wire);

    if (Buffer.from(value.envelope.ciphertext, 'base64url').byteLength > policy.quotas.maxUnitBytes + 16) {
      throw new HttpError(413, 'quota_exceeded');
    }

    const action = value.envelope.context.kind === 'tombstone' ? 'delete' : 'write';
    const body = syncWriteBody(value);
    const fingerprint = publicHash(JSON.stringify(body));
    const write = (uploaded?: BackupReference, reclaimedId?: string) =>
      this.access.withScope(actor, target, action, async (context) => {
        const {
          key,
          registry,
          writer,
          target: authorizedTarget,
        } = await authorizeSyncDevice(this.vault, context, policy, {
          authorization: value.authorization,
          operationId: value.operationId,
          body,
        });

        requireWritableLedger(context, value.envelope.context.objectId, action);

        const expected = { ...value.envelope.context, key, target: authorizedTarget };

        if (dataAad(expected) !== dataAad(value.envelope.context)) {
          throw new HttpError(409, 'envelope_context_invalid');
        }

        if (registry.phase !== 'ready') {
          throw new HttpError(409, 'rotation_required');
        }

        const [previous] = await context.tx
          .select()
          .from(commands)
          .where(
            and(
              this.predicate(commands, context, domain),
              eq(commands.userId, actor.principal.id),
              eq(commands.operationId, value.operationId),
            ),
          );

        if (previous) {
          if (previous.fingerprint !== fingerprint) {
            throw new HttpError(409, 'idempotency_conflict');
          }

          return { cursor: previous.cursor, checkpoint: previous.checkpoint };
        }

        if (registry.nonceRotationRequired || registry.acceptedWrites >= this.invocationLimit) {
          throw new HttpError(409, syncNonceBudgetExhausted);
        }

        const { head, current } = await this.writePosition(context, domain, value);

        await this.requireWriteQuota(context, domain, policy, current, bytes);

        const cursor = head.cursor + 1;
        const checkpoint = publicHash(syncCheckpointMessage(cursor, head.checkpoint, value.envelope));

        if (context.scope.objectBackup && !uploaded) {
          if (reclaimedId) {
            await this.payloads.clear(context, reclaimedId);
          }

          const reservation = await this.payloads.reserve(context, value.operationId, fingerprint, bytes);

          return { cursor, checkpoint, staging: { scopeId: context.scope.id, reservation } };
        }

        if (uploaded) {
          await this.payloads.requireReservation(context, uploaded.id);
        }

        const envelope = uploaded ?? value.envelope;
        const row = {
          tenantId: context.target.tenantId,
          scopeId: context.scope.id,
          domain,
          id: value.envelope.context.objectId,
          revision: value.envelope.context.revision,
          generation: key.generation,
          cursor,
          checkpoint,
          envelope,
          bytes,
          tombstone: value.envelope.context.kind === 'tombstone',
        };

        await context.tx
          .insert(units)
          .values(row)
          .onConflictDoUpdate({
            target: [units.tenantId, units.scopeId, units.domain, units.id],
            set: { ...row, updatedAt: new Date() },
          });

        await context.tx.insert(events).values({
          tenantId: row.tenantId,
          scopeId: row.scopeId,
          domain,
          cursor,
          checkpoint,
          previousCheckpoint: head.checkpoint,
          envelope,
          bytes,
        });

        await context.tx
          .insert(streams)
          .values({ tenantId: row.tenantId, scopeId: row.scopeId, domain, cursor, checkpoint })
          .onConflictDoUpdate({
            target: [streams.tenantId, streams.scopeId, streams.domain],
            set: { cursor, checkpoint },
          });

        await context.tx.insert(commands).values({
          tenantId: row.tenantId,
          scopeId: row.scopeId,
          domain,
          userId: actor.principal.id,
          operationId: value.operationId,
          fingerprint,
          cursor,
          checkpoint,
        });

        // The tenant lock covers every target using this key, including final object publication.
        const acceptedWrites = registry.acceptedWrites + 1;

        await context.tx
          .update(vaultSchema.keyScopes)
          .set({ acceptedWrites, nonceRotationRequired: acceptedWrites >= this.invocationLimit })
          .where(keyPredicate(key));

        await context.tx
          .update(vaultSchema.keyDevices)
          .set({ writeGeneration: key.generation, acceptedWrites: writer.accepted + 1 })
          .where(keyDevicePredicate(key, writer.id));

        if (uploaded) {
          await this.payloads.clear(context, uploaded.id);
        }

        return { cursor, checkpoint, publishedScope: context.scope.id };
      });

    // Record the slot before anything can reach S3. Publication then rechecks authority and head under the tenant lock.
    let result = await write();

    while (result.staging) {
      const { scopeId, reservation } = result.staging;

      if ('expiredId' in reservation) {
        await this.payloads.deleteObject(scopeId, reservation.expiredId);

        const reserved = await write(undefined, reservation.expiredId);

        result = reserved;
      } else {
        const uploaded = await this.payloads.upload(scopeId, reservation, value.envelope, wire, bytes);
        const published = await write(uploaded);

        result = published;
      }
    }

    if (result.publishedScope) {
      void this.notifyVault?.(result.publishedScope, domain, result.cursor).catch(() => undefined);
    }

    const receipt = { cursor: result.cursor, checkpoint: result.checkpoint };

    return value.protocols ? { ...receipt, protocol } : receipt;
  }

  private async writePosition(context: ScopeAccess, domain: string, value: z.output<typeof syncPushRequestSchema>) {
    const head = await this.head(context, domain);

    if (
      head.cursor !== value.head.cursor ||
      head.checkpoint !== value.head.checkpoint ||
      value.envelope.context.previousCheckpoint !== head.checkpoint
    ) {
      throw new HttpError(409, 'sync_conflict');
    }

    const [current] = await context.tx
      .select()
      .from(units)
      .where(and(this.predicate(units, context, domain), eq(units.id, value.envelope.context.objectId)));

    if (
      (current?.revision ?? 0) !== value.expectedRevision ||
      value.envelope.context.revision !== value.expectedRevision + 1
    ) {
      throw new HttpError(409, 'revision_conflict');
    }

    if (head.cursor >= 2_147_483_647) {
      throw new HttpError(409, 'cursor_exhausted');
    }

    return { head, current };
  }

  private async requireWriteQuota(
    context: ScopeAccess,
    domain: string,
    policy: DomainPolicy,
    current: typeof units.$inferSelect | undefined,
    bytes: number,
  ): Promise<void> {
    const [usage] = await context.tx
      .select({
        bytes: sql<number>`coalesce(sum(${units.bytes}),0)::integer`,
        count: sql<number>`count(*)::integer`,
      })
      .from(units)
      .where(this.predicate(units, context, domain));
    const [history] = await context.tx
      .select({ bytes: sql<number>`coalesce(sum(${events.bytes}),0)::integer` })
      .from(events)
      .where(this.predicate(events, context, domain));

    if (
      usage.count + (current ? 0 : 1) > policy.quotas.maxUnits ||
      usage.bytes - (current?.bytes ?? 0) + history.bytes + bytes * 2 > policy.quotas.maxScopeBytes
    ) {
      throw new HttpError(413, 'quota_exceeded');
    }
  }

  private predicate(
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

  private async head(context: ScopeAccess, domain: string): Promise<SyncHead> {
    const [head] = await context.tx
      .select({ cursor: streams.cursor, checkpoint: streams.checkpoint })
      .from(streams)
      .where(this.predicate(streams, context, domain));

    return head ?? { cursor: 0, checkpoint: null };
  }

  private async anchor(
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
      .where(and(this.predicate(events, context, domain), eq(events.cursor, requested.cursor)));

    if (anchor?.checkpoint !== requested.checkpoint) {
      throw new HttpError(409, 'sync_checkpoint_conflict');
    }
  }
}

function requireWritableLedger(context: ScopeAccess, objectId: string, action: 'write' | 'delete') {
  if (context.tenant.vaultKind === 'family' && (objectId !== householdLedgerObjectId || action !== 'write')) {
    throw new HttpError(403, 'scope_access_denied');
  }
}
