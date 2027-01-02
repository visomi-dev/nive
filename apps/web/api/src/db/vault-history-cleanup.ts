import { setTimeout as sleep } from 'node:timers/promises';

import { persistenceSchema, vaultSchema, type BackupObjects, type DatabaseResource } from '@visomi-stack/backend-db';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';

import { Access } from '../access/service';
import type { Transaction } from '../auth/shared/identity';

import { PersistenceMaintenance } from './maintenance';
import { matchingVaultPolicies, vaultPolicies } from './vault-product';

const { tenants, scopes } = persistenceSchema;
const { opaqueStreams } = vaultSchema;
const scopesPerPass = 4;
// Dedicated session advisory lock, separate from transaction locks on individual tenants.
const historyLock = 1_746_381_001;

type Target = { tenantId: string; scopeId: string };
export type HistoryCleanupReport = {
  scopes: number;
  events: number;
  tombstones: number;
  objects: number;
  failures: number;
  durationMs: number;
};

export function startVaultHistoryCleanup(
  enabled: boolean,
  database: DatabaseResource | undefined,
  objects: BackupObjects | undefined,
  report: (result: HistoryCleanupReport) => void,
  intervalMs = 60_000,
): { stop: () => Promise<void> } | undefined {
  if (!enabled) {
    return;
  }

  if (!database || !objects) {
    throw new Error('vault_history_cleanup_unavailable');
  }

  const controller = new AbortController();
  const runner = new VaultHistoryCleanup(database, objects, report, intervalMs);
  const finished = runner.run(controller.signal);

  return {
    stop: () => {
      controller.abort();

      return finished;
    },
  };
}

class VaultHistoryCleanup {
  private readonly maintenance: PersistenceMaintenance;

  private cursor: string | undefined;

  constructor(
    private readonly database: DatabaseResource,
    objects: BackupObjects,
    private readonly report: (result: HistoryCleanupReport) => void,
    private readonly intervalMs: number,
  ) {
    this.maintenance = new PersistenceMaintenance(Access.vault(database.db), objects);
  }

  async run(signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        const client = await this.database.pool.connect();

        await this.lead(client, signal);
      } catch {
        if (!signal.aborted) {
          this.report({ scopes: 0, events: 0, tombstones: 0, objects: 0, failures: 1, durationMs: 0 });
        }
      }

      await this.pause(signal);
    }
  }

  private async lead(client: PoolClient, stop: AbortSignal) {
    const lease = new AbortController();
    const disconnected = () => lease.abort();
    const signal = AbortSignal.any([stop, lease.signal]);

    client.on('error', disconnected);
    client.on('end', disconnected);

    try {
      signal.throwIfAborted();
      const {
        rows: [lock],
      } = await client.query<{ acquired: boolean }>('select pg_try_advisory_lock($1::bigint) as acquired', [
        historyLock,
      ]);

      while (lock.acquired && !signal.aborted) {
        await this.pass(signal);

        await this.pause(signal);
      }
    } finally {
      client.off('error', disconnected);
      client.off('end', disconnected);
      // End this session so a cancelled leader cannot return a held lock to the pool.
      client.release(true);
    }
  }

  private async pass(signal: AbortSignal) {
    const start = performance.now();
    const counts = { scopes: 0, events: 0, tombstones: 0, objects: 0, failures: 0 };

    try {
      const targets = await this.transaction((tx) => this.targets(tx, this.cursor));

      for (const target of targets) {
        if (signal.aborted) {
          break;
        }

        this.cursor = target.scopeId;
        counts.scopes++;

        await this.compactScope(target, signal, counts);
      }

      if (targets.length < scopesPerPass) {
        this.cursor = undefined;
      }
    } catch {
      counts.failures++;
    }

    this.report({ ...counts, durationMs: Math.max(0, performance.now() - start) });
  }

  private async compactScope(target: Target, signal: AbortSignal, counts: Omit<HistoryCleanupReport, 'durationMs'>) {
    try {
      const result = await this.maintenance.runHistory(
        (work) =>
          this.transaction(async (tx) => {
            signal.throwIfAborted();
            const context = await this.lockScope(tx, target);

            if (context) {
              return work(context);
            }
          }),
        100,
        signal,
      );

      if (result) {
        counts.events += result.events;
        counts.tombstones += result.tombstones;
        counts.objects += result.objects;
        counts.failures += result.failed;
      }
    } catch {
      counts.failures += Number(!signal.aborted);
    }
  }

  private targets(tx: Transaction, after: string | undefined) {
    return tx
      .select({ tenantId: scopes.tenantId, scopeId: scopes.id })
      .from(scopes)
      .innerJoin(tenants, eq(tenants.id, scopes.tenantId))
      .innerJoin(
        opaqueStreams,
        and(
          eq(opaqueStreams.scopeId, scopes.id),
          eq(opaqueStreams.tenantId, scopes.tenantId),
          eq(opaqueStreams.domain, 'private-resources'),
        ),
      )
      .where(and(this.vaultScope(), matchingVaultPolicies(vaultPolicies), after ? gt(scopes.id, after) : undefined))
      .orderBy(asc(scopes.id))
      .limit(scopesPerPass);
  }

  private async lockScope(tx: Transaction, target: Target) {
    const [tenant] = await tx
      .select()
      .from(tenants)
      .where(and(eq(tenants.id, target.tenantId), matchingVaultPolicies(vaultPolicies)))
      .for('update');

    if (!tenant) {
      return;
    }

    const [scope] = await tx
      .select()
      .from(scopes)
      .where(and(eq(scopes.tenantId, target.tenantId), eq(scopes.id, target.scopeId), this.vaultScope()));

    if (scope) {
      return { tx, target, tenant, scope, ancestry: [scope] };
    }
  }

  private vaultScope() {
    return and(
      eq(scopes.kind, 'resource'),
      eq(scopes.parentId, scopes.tenantId),
      eq(scopes.objectBackup, true),
      eq(scopes.deletingBackup, false),
    );
  }

  private transaction<T>(work: (tx: Transaction) => Promise<T>) {
    return this.database.db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '500ms'`);

      await tx.execute(sql`set local statement_timeout = '2s'`);

      return work(tx);
    });
  }

  private pause(signal: AbortSignal) {
    return sleep(this.intervalMs, undefined, { signal }).catch(() => undefined);
  }
}
