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
  syncBatchBody,
  syncWriteBody,
  syncWriteMembers,
  type SyncWriteMember,
  type SyncHead,
  type DomainPolicy,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';

import { publicHash } from './device-proof';
import { keyDevicePredicate, keyPredicate, VaultAccess } from './vault-access';
import { BackupPayloads, type BackupReference } from './backup-payload';
import { authorizeSyncDevice, recognizeRuntimeDevice } from './sync-device';
import { syncStreamPosition, SyncStateCheckpoints } from './sync-state';
import { readSyncActivity, storeSyncPublishProof } from './sync-activity';

const { opaqueUnits: units, opaqueEvents: events, opaqueStreams: streams, opaqueCommands: commands } = vaultSchema;
const generationInvocationLimit = 2 ** 30;

function negotiateSyncProtocol(
  offered: readonly number[],
  supported: readonly (typeof syncProtocol.supported)[number][] = syncProtocol.supported,
) {
  const protocol = selectSyncProtocol(offered, { ...syncProtocol, supported });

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

  activity(actor: SessionActor, target: unknown, domain: string, raw: unknown, csrf?: string) {
    const { access, vault, payloads } = this;

    return readSyncActivity({ access, vault, payloads }, actor, target, domain, { raw, csrf });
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

      if (value.capacity) {
        if (value.head.cursor !== head.cursor || value.head.checkpoint !== head.checkpoint) {
          throw new HttpError(409, 'revision_conflict');
        }

        await this.requireWriteQuota(context, domain, policy, [], value.capacity);
      }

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
    const protocol = negotiateSyncProtocol(value.protocols ?? [value.protocol], 'writes' in value ? [2] : [1]);

    if (protocol !== value.protocol) {
      throw new HttpError(400, 'sync_protocol_mismatch');
    }

    const policy = this.vault.policy(domain);
    const members = syncWriteMembers(value).map((member) => {
      if (Buffer.from(member.envelope.ciphertext, 'base64url').byteLength > policy.quotas.maxUnitBytes + 16) {
        throw new HttpError(413, 'quota_exceeded');
      }

      const wire = serializeDataEnvelope(member.envelope);

      return { ...member, wire, bytes: Buffer.byteLength(wire) };
    });
    const totalBytes = members.reduce((total, member) => total + member.bytes, 0);
    const action = members.some(({ envelope }) => envelope.context.kind === 'tombstone') ? 'delete' : 'write';
    const body = 'writes' in value ? syncBatchBody(value) : syncWriteBody(value);
    const fingerprint = publicHash(JSON.stringify(body));
    const householdBatch = 'writes' in value && value.householdBlocks === true;
    const write = (uploaded?: { reservationId: string; references: BackupReference[] }) =>
      this.access.withScope(actor, target, action, async (context) => {
        const {
          key,
          registry,
          writer,
          target: authorizedTarget,
          authorization,
        } = await authorizeSyncDevice(this.vault, context, policy, {
          authorization: value.authorization,
          operationId: value.operationId,
          body,
        });

        for (const { envelope } of members) {
          requireWritableLedger(
            context,
            this.access.householdBlocks,
            householdBatch,
            envelope.context.objectId,
            envelope.context.kind === 'tombstone' ? 'delete' : 'write',
          );

          if (dataAad({ ...envelope.context, key, target: authorizedTarget }) !== dataAad(envelope.context)) {
            throw new HttpError(409, 'envelope_context_invalid');
          }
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

        const acceptedWrites = registry.acceptedWrites + members.length;

        if (registry.nonceRotationRequired) {
          return undefined;
        }

        const { positions, current } = await this.writePositions(context, domain, value.head, members);
        const { cursor, checkpoint } = positions.at(-1)!;

        await this.requireWriteQuota(context, domain, policy, current, { count: members.length, bytes: totalBytes });

        if (acceptedWrites > this.invocationLimit) {
          // Commit the rotation requirement without publishing any member or consuming the remaining budget.
          await context.tx.update(vaultSchema.keyScopes).set({ nonceRotationRequired: true }).where(keyPredicate(key));

          return undefined;
        }

        if (context.scope.objectBackup && !uploaded) {
          const reservation = await this.payloads.reserve(context, domain, {
            operationId: value.operationId,
            fingerprint,
            bytes: totalBytes,
            count: members.length,
          });

          return { cursor, checkpoint, staging: { scopeId: context.scope.id, reservation } };
        }

        if (uploaded) {
          await this.payloads.requireReservation(context, uploaded.reservationId);
        }

        const stream = { tenantId: context.target.tenantId, scopeId: context.scope.id, domain };
        const rows = members.map(({ envelope, bytes }, index) => ({
          ...stream,
          id: envelope.context.objectId,
          revision: envelope.context.revision,
          generation: key.generation,
          cursor: positions[index].cursor,
          checkpoint: positions[index].checkpoint,
          envelope: uploaded?.references[index] ?? envelope,
          bytes,
          tombstone: envelope.context.kind === 'tombstone',
        }));

        await context.tx
          .insert(units)
          .values(rows)
          .onConflictDoUpdate({
            target: [units.tenantId, units.scopeId, units.domain, units.id],
            set: {
              revision: sql`excluded.revision`,
              generation: sql`excluded.generation`,
              cursor: sql`excluded.cursor`,
              checkpoint: sql`excluded.checkpoint`,
              envelope: sql`excluded.envelope`,
              bytes: sql`excluded.bytes`,
              tombstone: sql`excluded.tombstone`,
              updatedAt: new Date(),
            },
          });

        await context.tx.insert(events).values(
          rows.map((row, index) => ({
            ...stream,
            cursor: row.cursor,
            checkpoint: row.checkpoint,
            previousCheckpoint: positions[index].previousCheckpoint,
            envelope: row.envelope,
            bytes: row.bytes,
          })),
        );

        await storeSyncPublishProof(context, stream, cursor, {
          ...authorization,
          protocol,
          count: members.length,
          localAgent: actor.principal.method === 'local-agent',
        });

        await context.tx
          .insert(streams)
          .values({ ...stream, cursor, checkpoint })
          .onConflictDoUpdate({
            target: [streams.tenantId, streams.scopeId, streams.domain],
            set: { cursor, checkpoint },
          });

        await context.tx.insert(commands).values({
          ...stream,
          userId: actor.principal.id,
          operationId: value.operationId,
          fingerprint,
          cursor,
          checkpoint,
        });

        // The tenant lock covers every target using this key, including final object publication.
        await context.tx
          .update(vaultSchema.keyScopes)
          .set({ acceptedWrites, nonceRotationRequired: acceptedWrites >= this.invocationLimit })
          .where(keyPredicate(key));

        await context.tx
          .update(vaultSchema.keyDevices)
          .set({ writeGeneration: key.generation, acceptedWrites: writer.accepted + members.length })
          .where(keyDevicePredicate(key, writer.id));

        if (uploaded) {
          await this.payloads.clear(context, uploaded.reservationId);
        }

        return { cursor, checkpoint, publishedScope: context.scope.id };
      });

    // Record the slot before anything can reach S3. Publication then rechecks authority and head under the tenant lock.
    let result = await write();

    if (result?.staging) {
      const { scopeId, reservation } = result.staging;
      const references = await this.payloads.uploadBatch(scopeId, reservation, members);

      const published = await write({ reservationId: reservation.id, references });

      result = published;
    }

    if (!result) {
      throw new HttpError(409, syncNonceBudgetExhausted);
    }

    if (result.publishedScope) {
      void this.notifyVault?.(result.publishedScope, domain, result.cursor).catch(() => undefined);
    }

    const receipt = { cursor: result.cursor, checkpoint: result.checkpoint };

    return value.protocols || protocol === 2 ? { ...receipt, protocol } : receipt;
  }

  private async writePositions(
    context: ScopeAccess,
    domain: string,
    requested: SyncHead,
    members: readonly SyncWriteMember[],
  ) {
    const head = await this.head(context, domain);

    if (head.cursor !== requested.cursor || head.checkpoint !== requested.checkpoint) {
      throw new HttpError(409, 'sync_conflict');
    }

    if (head.cursor + members.length > 2_147_483_647) {
      throw new HttpError(409, 'cursor_exhausted');
    }

    const current = await context.tx
      .select({ id: units.id, revision: units.revision, bytes: units.bytes })
      .from(units)
      .where(
        and(
          this.predicate(units, context, domain),
          inArray(
            units.id,
            members.map(({ envelope }) => envelope.context.objectId),
          ),
        ),
      );
    const revisions = new Map(current.map(({ id, revision }) => [id, revision]));
    let { cursor, checkpoint } = head;
    const positions = members.map(({ envelope, expectedRevision }) => {
      if (envelope.context.previousCheckpoint !== checkpoint) {
        throw new HttpError(409, 'sync_conflict');
      }

      if (
        (revisions.get(envelope.context.objectId) ?? 0) !== expectedRevision ||
        envelope.context.revision !== expectedRevision + 1
      ) {
        throw new HttpError(409, 'revision_conflict');
      }

      const previousCheckpoint = checkpoint;

      checkpoint = publicHash(syncCheckpointMessage(++cursor, previousCheckpoint, envelope));

      return { cursor, checkpoint, previousCheckpoint };
    });

    return { positions, current };
  }

  private async requireWriteQuota(
    context: ScopeAccess,
    domain: string,
    policy: DomainPolicy,
    current: { bytes: number }[],
    { count, bytes }: { count: number; bytes: number },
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
      usage.count + count - current.length > policy.quotas.maxUnits ||
      usage.bytes - current.reduce((total, unit) => total + unit.bytes, 0) + history.bytes + bytes * 2 >
        policy.quotas.maxScopeBytes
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

function requireWritableLedger(
  context: ScopeAccess,
  blocks: boolean,
  householdBatch: boolean,
  objectId: string,
  action: 'write' | 'delete',
) {
  const household = context.tenant.vaultKind === 'family';

  if (householdBatch && (!blocks || !household)) {
    throw new HttpError(403, 'scope_access_denied');
  }

  if (household && (objectId === householdLedgerObjectId ? action === 'delete' : !blocks)) {
    throw new HttpError(403, 'scope_access_denied');
  }
}
