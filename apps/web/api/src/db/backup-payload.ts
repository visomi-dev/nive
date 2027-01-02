import { randomUUID } from 'node:crypto';

import { vaultSchema, type BackupObjects } from '@visomi-stack/backend-db';
import {
  dataEnvelopeSchema,
  deserializeDataEnvelope,
  encodedBytes,
  isAssistantJobKeyRecord,
  type DataEnvelope,
} from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, inArray, ne, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { ScopeAccess } from '../access/service';

import { publicHash } from './device-proof';

export const backupReferenceSchema = z.strictObject({
  format: z.literal('vault-object'),
  version: z.literal(1),
  id: z.uuid(),
  digest: encodedBytes(32),
  generation: z.number().int().positive(),
});

// Reservation rollover only considers the manual queue. History retries have their own lifetime.
export const historyReclamationDomain = 'history/private-resources';

type StoredEnvelope = typeof vaultSchema.opaqueEvents.$inferSelect.envelope;
type StagedObjects = { id: string; additionalIds: string[] };
type BackupReservation = StagedObjects & { expiresAt: Date };
export type BackupReference = z.output<typeof backupReferenceSchema>;
const { backupStaging, backupReclamation, opaqueEvents, opaqueUnits, opaqueStreams } = vaultSchema;
const uploadConcurrency = 16;

export class BackupPayloads {
  constructor(private readonly objects?: BackupObjects) {}

  async reserve(
    context: ScopeAccess,
    domain: string,
    {
      operationId,
      fingerprint,
      bytes,
      count,
    }: { operationId: string; fingerprint: string; bytes: number; count: number },
  ): Promise<BackupReservation> {
    this.requireObjects();
    const prior = await this.staged(context);
    const now = Date.now();
    const expiresAt = new Date(now + 60_000);

    if (prior && prior.expiresAt.getTime() > now) {
      if (prior.ownerId !== context.actor.principal.id || prior.operationId !== operationId) {
        throw new HttpError(503, 'vault_backup_unavailable');
      }

      if (prior.fingerprint !== fingerprint || prior.bytes !== bytes || prior.additionalIds.length + 1 !== count) {
        throw new HttpError(409, 'idempotency_conflict');
      }

      await context.tx.update(backupStaging).set({ expiresAt }).where(eq(backupStaging.scopeId, context.scope.id));

      return { id: prior.id, additionalIds: prior.additionalIds, expiresAt };
    }

    if (prior) {
      // Bound abandoned uploads to one rollover while unreferenced objects await maintenance.
      const pendingCleanup = await this.reclaimable(context, undefined, 1);

      if (pendingCleanup.length) {
        throw new HttpError(503, 'vault_backup_unavailable');
      }

      await context.tx
        .insert(backupReclamation)
        .values(
          [prior.id, ...prior.additionalIds].map((id) => ({
            tenantId: context.scope.tenantId,
            scopeId: context.scope.id,
            domain,
            id,
          })),
        )
        .onConflictDoNothing();

      await this.clear(context, prior.id);
    }

    const id = randomUUID();
    const additionalIds = Array.from({ length: count - 1 }, () => randomUUID());

    await context.tx.insert(backupStaging).values({
      tenantId: context.scope.tenantId,
      scopeId: context.scope.id,
      ownerId: context.actor.principal.id,
      operationId,
      fingerprint,
      bytes,
      expiresAt,
      id,
      additionalIds,
    });

    return { id, additionalIds, expiresAt };
  }

  async expired(context: ScopeAccess): Promise<StagedObjects | undefined> {
    const staged = await this.staged(context);

    return staged && staged.expiresAt.getTime() <= Date.now() ? staged : undefined;
  }

  async deleteObject(scopeId: string, id: string, signal?: AbortSignal): Promise<void> {
    try {
      await (signal
        ? this.requireObjects().delete(this.key(scopeId, id), signal)
        : this.requireObjects().delete(this.key(scopeId, id)));
    } catch {
      throw new HttpError(503, 'vault_backup_unavailable');
    }
  }

  async uploadBatch(
    scopeId: string,
    reservation: BackupReservation,
    members: readonly { envelope: DataEnvelope; wire: string; bytes: number }[],
  ): Promise<BackupReference[]> {
    const references: BackupReference[] = [];

    // At most four rounds for 64 members. Each round has one 4s PUT and one 4s GET per member.
    for (let offset = 0; offset < members.length; offset += uploadConcurrency) {
      const round = await Promise.allSettled(
        members
          .slice(offset, offset + uploadConcurrency)
          .map((member, index) => this.upload(scopeId, reservation, offset + index, member)),
      );

      for (const result of round) {
        if (result.status === 'rejected') {
          throw new HttpError(503, 'vault_backup_unavailable');
        }

        references.push(result.value);
      }
    }

    return references;
  }

  async acknowledgeStaged(context: ScopeAccess, reservation: StagedObjects, ids: string[]): Promise<number> {
    const staged = await this.staged(context);

    if (staged?.id !== reservation.id) {
      return 0;
    }

    const additionalIds = staged.additionalIds.filter((id) => !ids.includes(id));
    const removed = staged.additionalIds.length - additionalIds.length;

    if (ids.includes(staged.id)) {
      const cleared = await this.clear(context, staged.id);

      return removed + cleared;
    }

    await context.tx.update(backupStaging).set({ additionalIds }).where(eq(backupStaging.scopeId, context.scope.id));

    return removed;
  }

  async requireReservation(context: ScopeAccess, id: string): Promise<void> {
    const staged = await this.staged(context);

    if (staged?.id !== id || staged.expiresAt.getTime() <= Date.now()) {
      throw new HttpError(503, 'vault_backup_unavailable');
    }
  }

  async clear(context: ScopeAccess, id: string): Promise<number> {
    const reservation = and(eq(backupStaging.scopeId, context.scope.id), eq(backupStaging.id, id));

    // The current gateway has already published, deleted, or queued every member it is about to clear.
    await context.tx
      .update(backupStaging)
      .set({ additionalIds: [] })
      .where(and(reservation, sql`cardinality(${backupStaging.additionalIds}) > 0`));

    const rows = await context.tx.delete(backupStaging).where(reservation).returning({ id: backupStaging.id });

    return rows.length;
  }

  async read(
    scope: Pick<ScopeAccess['scope'], 'id' | 'objectBackup'>,
    value: StoredEnvelope,
    bytes: number,
    personal = false,
  ): Promise<DataEnvelope> {
    if (!scope.objectBackup) {
      const envelope = dataEnvelopeSchema.parse(value);

      return requireEnvelopeWorkspace(envelope, personal);
    }

    const objects = this.requireObjects();

    try {
      const reference = backupReferenceSchema.parse(value);

      if (bytes < 1 || bytes > 1_410_000) {
        throw new Error();
      }

      const wire = await objects.get(this.key(scope.id, reference.id), bytes);

      if (Buffer.byteLength(wire) !== bytes || publicHash(wire) !== reference.digest) {
        throw new Error();
      }

      const envelope = deserializeDataEnvelope(wire);

      if (reference.generation !== envelope.context.key.generation) {
        throw new Error();
      }

      return requireEnvelopeWorkspace(envelope, personal);
    } catch {
      throw new HttpError(503, 'vault_backup_unavailable');
    }
  }

  async rememberCompacted(
    context: Pick<ScopeAccess, 'tx' | 'scope'>,
    domain: string,
    removed: { envelope: StoredEnvelope }[],
  ) {
    await context.tx
      .insert(backupReclamation)
      .values(
        removed.map(({ envelope }) => ({
          tenantId: context.scope.tenantId,
          scopeId: context.scope.id,
          domain,
          id: backupReferenceSchema.parse(envelope).id,
        })),
      )
      .onConflictDoNothing();
  }

  async reclaimable(
    context: Pick<ScopeAccess, 'tx' | 'scope'>,
    domain: string | undefined,
    limit: number,
  ): Promise<string[]> {
    const { tx, scope } = context;
    const scoped = (table: typeof opaqueEvents | typeof opaqueUnits | typeof opaqueStreams | typeof backupStaging) =>
      and(eq(table.tenantId, scope.tenantId), eq(table.scopeId, scope.id));
    const id = backupReclamation.id;
    const events = tx
      .select({ one: sql`1` })
      .from(opaqueEvents)
      .where(and(scoped(opaqueEvents), sql`${opaqueEvents.envelope}->>'id' = ${id}::text`));
    const units = tx
      .select({ one: sql`1` })
      .from(opaqueUnits)
      .where(and(scoped(opaqueUnits), sql`${opaqueUnits.envelope}->>'id' = ${id}::text`));
    const snapshots = tx
      .select({ one: sql`1` })
      .from(opaqueStreams)
      .where(
        and(
          scoped(opaqueStreams),
          sql`${opaqueStreams.snapshotUnits} @> jsonb_build_array(jsonb_build_object('envelope', jsonb_build_object('id', ${id})))`,
        ),
      );
    const staging = tx
      .select({ one: sql`1` })
      .from(backupStaging)
      .where(and(scoped(backupStaging), eq(backupStaging.id, id)));
    const ready = await tx
      .select({ id })
      .from(backupReclamation)
      .where(
        and(
          this.reclamationScope(context, domain),
          notExists(events),
          notExists(units),
          notExists(snapshots),
          notExists(staging),
        ),
      )
      .orderBy(asc(id))
      .limit(limit);

    // Publication uses a fresh staging ID. A snapshot can only copy refs from current units at its committed head.
    // Once a key has no references under this lock, neither path can attach it again.
    return ready.map((row) => row.id);
  }

  async acknowledge(context: Pick<ScopeAccess, 'tx' | 'scope'>, domain: string, ids: string[]) {
    const deleted = await context.tx
      .delete(backupReclamation)
      .where(and(this.reclamationScope(context, domain), inArray(backupReclamation.id, ids)))
      .returning({ id: backupReclamation.id });

    return deleted.length;
  }

  async scopeObjects(context: ScopeAccess) {
    const staged = await this.staged(context);

    if (staged && staged.expiresAt.getTime() > Date.now()) {
      throw new HttpError(409, 'vault_backup_busy');
    }

    const rows = await context.tx
      .select({ envelope: opaqueEvents.envelope })
      .from(opaqueEvents)
      .where(and(eq(opaqueEvents.tenantId, context.scope.tenantId), eq(opaqueEvents.scopeId, context.scope.id)));
    const compacted = await context.tx
      .select({ id: backupReclamation.id })
      .from(backupReclamation)
      .where(this.reclamationScope(context));
    const ids = new Set(rows.map(({ envelope }) => backupReferenceSchema.parse(envelope).id));

    for (const row of compacted) {
      ids.add(row.id);
    }

    return { ids, stagedId: staged?.id };
  }

  requireObjects(): BackupObjects {
    if (!this.objects) {
      throw new HttpError(503, 'vault_backup_unavailable');
    }

    return this.objects;
  }

  private async upload(
    scopeId: string,
    reservation: BackupReservation,
    index: number,
    { envelope, wire, bytes }: { envelope: DataEnvelope; wire: string; bytes: number },
  ): Promise<BackupReference> {
    const { expiresAt } = reservation;
    const id = index === 0 ? reservation.id : reservation.additionalIds[index - 1];

    // Leave more than the signed request lifetime for a PUT before allowing reclamation.
    if (expiresAt.getTime() <= Date.now() + 20_000) {
      throw new HttpError(503, 'vault_backup_unavailable');
    }

    const key = this.key(scopeId, id);
    const digest = publicHash(wire);
    const objects = this.requireObjects();

    try {
      try {
        await objects.put(key, wire);
      } catch {
        // This PUT or a concurrent retry may have stored the immutable object.
      }

      const stored = await objects.get(key, bytes);

      if (stored !== wire) {
        throw new Error();
      }
    } catch {
      throw new HttpError(503, 'vault_backup_unavailable');
    }

    return { format: 'vault-object', version: 1, id, digest, generation: envelope.context.key.generation };
  }

  private key(scopeId: string, id: string) {
    return `vault-backups/${scopeId}/${id}`;
  }

  private reclamationScope(context: Pick<ScopeAccess, 'scope'>, domain?: string) {
    return and(
      eq(backupReclamation.tenantId, context.scope.tenantId),
      eq(backupReclamation.scopeId, context.scope.id),
      domain === undefined
        ? ne(backupReclamation.domain, historyReclamationDomain)
        : eq(backupReclamation.domain, domain),
    );
  }

  private async staged(context: ScopeAccess) {
    const [staged] = await context.tx.select().from(backupStaging).where(eq(backupStaging.scopeId, context.scope.id));

    return staged;
  }
}

function requireEnvelopeWorkspace(envelope: DataEnvelope, personal: boolean): DataEnvelope {
  if (!personal && isAssistantJobKeyRecord(envelope.context)) {
    throw new HttpError(409, 'envelope_context_invalid');
  }

  return envelope;
}
