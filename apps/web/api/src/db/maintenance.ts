import { persistenceSchema, vaultSchema, type BackupObjects } from '@visomi-stack/backend-db';
import { operationClockSkewMs, operationWindowMs, retentionDayMs, type DomainPolicy } from '@visomi-stack/shared-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import { input, type Access, type ScopeAccess, type SessionActor } from '../access/service';
import { requireFullBrowser } from '../auth/shared/identity';

import { BackupPayloads, historyReclamationDomain } from './backup-payload';
import { scopeId, VaultAccess } from './vault-access';
import { opaqueRetentionCutoff, syncStreamPosition, SyncStateCheckpoints } from './sync-state';

export const maintenanceSchema = z.strictObject({ limit: z.number().int().min(1).max(100) });
const { records, commands } = persistenceSchema;
const { opaqueEvents: events, opaqueStreams: streams, opaqueUnits: units, keyChallenges } = vaultSchema;

type HistoryScope = Pick<ScopeAccess, 'tx' | 'target' | 'tenant' | 'scope' | 'ancestry'>;
type WithHistoryScope = <T>(work: (context: HistoryScope) => Promise<T>) => Promise<T | undefined>;

/** Bounded maintenance operations. The executable owns scheduling. */
export class PersistenceMaintenance {
  private readonly backups: BackupPayloads;
  private readonly checkpoints: SyncStateCheckpoints;

  constructor(
    private readonly access: Access,
    objects?: BackupObjects,
  ) {
    this.backups = new BackupPayloads(objects);
    this.checkpoints = new SyncStateCheckpoints(access, this.backups);
  }

  async deleteVault(
    actor: SessionActor,
    target: unknown,
    confirmation: string,
    invalidate?: (scopeId: string) => void,
  ) {
    this.backups.requireObjects();
    const deleting = <T>(work: (context: ScopeAccess) => Promise<T>) =>
      this.access.withScope(
        actor,
        target,
        'delete',
        async (context) => {
          if (context.tenant.vaultKind === 'family') {
            requireFullBrowser(actor.principal);
          }

          if (
            !context.membership.owner ||
            context.scope.kind !== 'resource' ||
            !context.scope.objectBackup ||
            context.scope.id !== confirmation
          ) {
            throw new HttpError(403, 'scope_access_denied');
          }

          return work(context);
        },
        true,
      );

    // Once destruction starts, failed external deletes remain retryable and the scope cannot accept new writes.
    const changedScope = await deleting(async (context) => {
      await context.tx
        .update(persistenceSchema.scopes)
        .set({ deletingBackup: true })
        .where(eq(persistenceSchema.scopes.id, context.scope.id));

      return context.scope.id;
    });

    invalidate?.(changedScope);

    const { ids, stagedId } = await deleting((context) => this.backups.scopeObjects(context));

    for (const id of ids) {
      await this.backups.deleteObject(changedScope, id);
    }

    if (stagedId) {
      await this.backups.deleteObject(changedScope, stagedId);
    }

    return deleting(async (context) => {
      if (stagedId) {
        await this.backups.clear(context, stagedId);
      }

      await context.tx
        .delete(persistenceSchema.scopes)
        .where(
          and(
            eq(persistenceSchema.scopes.tenantId, context.target.tenantId),
            eq(persistenceSchema.scopes.id, context.scope.id),
          ),
        );

      return { changed: true as const };
    });
  }

  async run(actor: SessionActor, target: unknown, domain: string, raw: unknown, objectOnly = false) {
    const { limit } = input(maintenanceSchema, raw);
    const policy = this.access.policy.domains.find((entry) => entry.domain === domain);

    if (!policy || policy.location === 'local') {
      throw new HttpError(409, 'domain_adapter_incompatible');
    }

    const owned = <T>(work: (context: ScopeAccess) => Promise<T>) =>
      this.access.withScope(actor, target, 'delete', async (context) => {
        if (context.tenant.vaultKind === 'family') {
          requireFullBrowser(actor.principal);
        }

        if (!context.membership.owner || context.scope.kind !== policy.authorization.scope) {
          throw new HttpError(403, 'scope_access_denied');
        }

        return work(context);
      });

    const result = await owned(async (context) => {
      if (context.scope.objectBackup && policy.readers !== 'client-keys-only') {
        throw new HttpError(409, 'domain_adapter_incompatible');
      }

      if (objectOnly && !context.scope.objectBackup) {
        throw new HttpError(409, 'capability_unavailable');
      }

      const now = Date.now();
      const receipts = await this.expireReceipts(context, policy, limit, now);

      if (policy.readers === 'server-authorized') {
        const retained = await this.saas(context, policy, limit, now);

        return { counts: { receipts, ...retained, events: 0, tombstones: 0, challenges: 0 } };
      }

      const challenges = await this.expireChallenges(context, policy, limit, now);
      const compacted = await this.compactHistory(context, policy, limit, now, false);
      const counts = { receipts, events: 0, tombstones: 0, ...compacted, challenges, scrubbed: 0, purged: 0 };

      if (!context.scope.objectBackup) {
        return { counts };
      }

      this.backups.requireObjects();
      const staged = await this.backups.expired(context);
      // Keep the reservation ID stable until the final delete so partial cleanup can resume.
      const stagedIds = staged ? [...staged.additionalIds, staged.id].slice(0, limit) : [];
      const remaining = limit - stagedIds.length;
      const publishedIds = await (remaining ? this.backups.reclaimable(context, domain, remaining) : []);

      return { counts, cleanup: { scope: context.scope.id, staged, stagedIds, publishedIds } };
    });

    if (!result.cleanup) {
      return result.counts;
    }

    const { scope, staged, stagedIds, publishedIds } = result.cleanup;

    // The floor and reclamation records are durable before any S3 DELETE. A failed or interrupted batch can repeat.
    await Promise.all([...stagedIds, ...publishedIds].map((id) => this.backups.deleteObject(scope, id)));

    const counts = await (staged || publishedIds.length
      ? owned(async (context) => {
          const abandonedObjects = await (staged ? this.backups.acknowledgeStaged(context, staged, stagedIds) : 0);
          const publishedObjects = await (publishedIds.length
            ? this.backups.acknowledge(context, domain, publishedIds)
            : 0);

          return { abandonedObjects, publishedObjects };
        })
      : { abandonedObjects: 0, publishedObjects: 0 });

    return { ...result.counts, ...counts };
  }

  async runHistory(withScope: WithHistoryScope, batchSize: number, signal: AbortSignal) {
    const { limit } = input(maintenanceSchema, { limit: batchSize });
    const policy = new VaultAccess(this.access).policy('private-resources');
    const result = await withScope(async (context) => {
      const compacted = await this.compactHistory(context, policy, limit, Date.now(), true);

      if (!compacted) {
        return;
      }

      const ids = await this.backups.reclaimable(context, historyReclamationDomain, limit);

      signal.throwIfAborted();

      return { ...compacted, scope: context.scope.id, ids };
    });

    if (!result) {
      return;
    }

    signal.throwIfAborted();
    // Only this queue can be drained by the runner. Abandoned uploads use the manual queue.
    const { events: compactedEvents, tombstones, scope, ids } = result;
    const outcomes = await Promise.allSettled(ids.map((id) => this.backups.deleteObject(scope, id, signal)));
    const deleted = ids.filter((_, index) => outcomes[index].status === 'fulfilled');
    const failed = ids.length - deleted.length;
    const objects = await (deleted.length && !signal.aborted
      ? withScope((context) => this.backups.acknowledge(context, historyReclamationDomain, deleted))
      : 0);

    return { events: compactedEvents, tombstones, objects: objects ?? 0, failed };
  }

  private predicate(
    table: { tenantId: AnyPgColumn; scopeId: AnyPgColumn; domain: AnyPgColumn },
    context: Pick<ScopeAccess, 'target' | 'scope'>,
    domain: string,
  ) {
    return and(
      eq(table.tenantId, context.target.tenantId),
      eq(table.scopeId, context.scope.id),
      eq(table.domain, domain),
    );
  }

  private async expireReceipts(context: ScopeAccess, policy: DomainPolicy, limit: number, now: number) {
    const table = policy.readers === 'server-authorized' ? commands : vaultSchema.opaqueCommands;
    const predicate = this.predicate(table, context, policy.domain);
    // A future-dated accepted UUID still gets its complete retry window before its receipt can disappear.
    const cutoff = new Date(now - operationWindowMs(policy) - operationClockSkewMs);
    const expired = await context.tx
      .select({ userId: table.userId, operationId: table.operationId })
      .from(table)
      .where(and(predicate, lte(table.createdAt, cutoff)))
      .orderBy(asc(table.createdAt), asc(table.operationId))
      .limit(limit);

    for (const row of expired) {
      await context.tx
        .delete(table)
        .where(and(predicate, eq(table.userId, row.userId), eq(table.operationId, row.operationId)));
    }

    return expired.length;
  }

  private async saas(context: ScopeAccess, policy: DomainPolicy, limit: number, now: number) {
    const predicate = this.predicate(records, context, policy.domain);
    let scrubbed = 0;

    if (policy.retention.activeDays !== null) {
      const duration = policy.retention.activeDays * retentionDayMs;
      const expired = await context.tx
        .select({ id: records.id, createdAt: records.createdAt })
        .from(records)
        .where(and(predicate, isNull(records.deletedAt), lte(records.createdAt, new Date(now - duration))))
        .orderBy(asc(records.createdAt), asc(records.id))
        .limit(limit);

      for (const row of expired) {
        await context.tx
          .update(records)
          .set({
            title: '',
            body: '',
            deletedAt: new Date(row.createdAt.getTime() + duration),
            updatedAt: new Date(now),
          })
          .where(and(predicate, eq(records.id, row.id)));
      }

      scrubbed = expired.length;
    }

    const expired = await context.tx
      .select({ id: records.id })
      .from(records)
      .where(
        and(predicate, lte(records.deletedAt, new Date(now - policy.retention.deletionGraceDays * retentionDayMs))),
      )
      .orderBy(asc(records.deletedAt), asc(records.id))
      .limit(limit);

    if (expired.length) {
      await context.tx.delete(records).where(
        and(
          predicate,
          inArray(
            records.id,
            expired.map((row) => row.id),
          ),
        ),
      );
    }

    return { scrubbed, purged: expired.length };
  }

  private async expireChallenges(
    context: ScopeAccess,
    policy: Extract<DomainPolicy, { readers: 'client-keys-only' }>,
    limit: number,
    now: number,
  ) {
    const key = new VaultAccess(this.access).key(context, policy, 1);
    const challenges = await context.tx
      .select({ id: keyChallenges.id })
      .from(keyChallenges)
      .where(
        and(
          eq(keyChallenges.tenantId, context.target.tenantId),
          eq(keyChallenges.scopeId, scopeId(key.scope)),
          eq(keyChallenges.domain, policy.domain),
          lte(keyChallenges.expiresAt, new Date(now)),
        ),
      )
      .orderBy(asc(keyChallenges.expiresAt), asc(keyChallenges.id))
      .limit(limit);

    if (challenges.length) {
      await context.tx.delete(keyChallenges).where(
        and(
          eq(keyChallenges.tenantId, context.target.tenantId),
          eq(keyChallenges.scopeId, scopeId(key.scope)),
          eq(keyChallenges.domain, policy.domain),
          inArray(
            keyChallenges.id,
            challenges.map((row) => row.id),
          ),
        ),
      );
    }

    return challenges.length;
  }

  private async compactHistory(
    context: HistoryScope,
    policy: Extract<DomainPolicy, { readers: 'client-keys-only' }>,
    limit: number,
    now: number,
    automatic: boolean,
  ) {
    const predicate = this.predicate(streams, context, policy.domain);
    const [stream] = await context.tx.select(syncStreamPosition).from(streams).where(predicate);

    if (!stream) {
      return;
    }

    const cutoff = opaqueRetentionCutoff(policy, now);
    const ceiling = await this.checkpoints.compactionHead(context, policy, stream, automatic);

    if (ceiling === undefined) {
      return;
    }

    const reclaimQueue = automatic ? historyReclamationDomain : policy.domain;
    const candidates = await context.tx
      .select({
        cursor: events.cursor,
        checkpoint: events.checkpoint,
        previousCheckpoint: events.previousCheckpoint,
        createdAt: events.createdAt,
        envelope: events.envelope,
      })
      .from(events)
      .where(
        and(
          this.predicate(events, context, policy.domain),
          gt(events.cursor, stream.floorCursor),
          lte(events.cursor, ceiling),
        ),
      )
      .orderBy(asc(events.cursor))
      .limit(limit);
    let cursor = stream.floorCursor;
    let checkpoint = stream.floorCheckpoint;
    let compacted = 0;

    for (const event of candidates) {
      if (event.createdAt > cutoff) {
        break;
      }

      if (event.cursor !== cursor + 1 || event.previousCheckpoint !== checkpoint) {
        throw new HttpError(409, 'sync_checkpoint_conflict');
      }

      cursor = event.cursor;
      checkpoint = event.checkpoint;
      compacted++;
    }

    if (compacted) {
      if (context.scope.objectBackup) {
        await this.backups.rememberCompacted(context, reclaimQueue, candidates.slice(0, compacted));
      }

      await context.tx.update(streams).set({ floorCursor: cursor, floorCheckpoint: checkpoint }).where(predicate);

      await context.tx
        .delete(events)
        .where(
          and(
            this.predicate(events, context, policy.domain),
            gt(events.cursor, stream.floorCursor),
            lte(events.cursor, cursor),
          ),
        );
    }

    const tombstones = await context.tx
      .select({ id: units.id, envelope: units.envelope })
      .from(units)
      .where(
        and(
          this.predicate(units, context, policy.domain),
          eq(units.tombstone, true),
          isNotNull(units.envelope),
          lte(units.cursor, cursor),
          lte(units.updatedAt, cutoff),
        ),
      )
      .orderBy(asc(units.cursor))
      .limit(limit);

    if (tombstones.length) {
      if (automatic) {
        await this.backups.rememberCompacted(
          context,
          historyReclamationDomain,
          tombstones.map(({ envelope }) => ({
            envelope: envelope!,
          })),
        );
      }

      // Keep minimal revision gravestones. Removing them would permit stale ciphertext to resurrect a deleted object.
      await context.tx
        .update(units)
        .set({ envelope: null, bytes: 0 })
        .where(
          and(
            this.predicate(units, context, policy.domain),
            inArray(
              units.id,
              tombstones.map((row) => row.id),
            ),
          ),
        );
    }

    return { events: compacted, tombstones: tombstones.length };
  }
}
