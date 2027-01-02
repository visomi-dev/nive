import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { createDatabase, persistenceSchema, vaultSchema, type BackupObjects } from '@visomi-stack/backend-db';
import { backupBucket, backupS3Client } from '@visomi-stack/dev-testing/s3';
import { retentionDayMs, vaultSpaceUsageBody, vaultSpaceUsageVersion } from '@visomi-stack/shared-db';
import { and, asc, eq, sql } from 'drizzle-orm';
import { beforeEach, expect, it, vi } from 'vitest';

import { backupReferenceSchema } from '../../src/db/backup-payload';
import { startVaultHistoryCleanup, type HistoryCleanupReport } from '../../src/db/vault-history-cleanup';
import { frozenVaultPolicy } from '../../src/db/vault-product';

import { deferred, historyScope } from './support/history-cleanup';
import { backupObjects, enableBackupObjects, postgres, resource, s3Endpoint } from './support/persistence';
import { authorize, deliver, identity, membershipHead, push, request, transition } from './support/vault';

enableBackupObjects((objects) => objects);
vi.stubEnv('VAULT_SPACE_WARNING', 'on');
vi.stubEnv('VAULT_HISTORY_CLEANUP', 'on');
const { opaqueEvents, opaqueStreams, opaqueCommands, keyScopes, backupReclamation, opaqueUnits } = vaultSchema;

beforeEach(async () => {
  // Each test starts from fresh history inside the disposable Compose project.
  await resource.db.delete(persistenceSchema.tenants);
});

function track(scopeId: string) {
  const scope = eq(opaqueEvents.scopeId, scopeId);

  return {
    age: (days: number, cursor?: number) =>
      resource.db
        .update(opaqueEvents)
        .set({ createdAt: new Date(Date.now() - days * retentionDayMs) })
        .where(and(scope, cursor === undefined ? undefined : eq(opaqueEvents.cursor, cursor))),
    events: () => resource.db.select().from(opaqueEvents).where(scope).orderBy(asc(opaqueEvents.cursor)),
    floor: () =>
      resource.db
        .select({ cursor: opaqueStreams.floorCursor })
        .from(opaqueStreams)
        .where(eq(opaqueStreams.scopeId, scopeId)),
    queue: () => resource.db.select().from(backupReclamation).where(eq(backupReclamation.scopeId, scopeId)),
  };
}

async function pass(objects = backupObjects!) {
  // PostgreSQL can still hold the previous pass's advisory lock after the client disconnects.
  await vi.waitFor(async () => {
    const { rows } = await resource.db.execute(sql`
      SELECT 1
      FROM pg_locks
      WHERE locktype = 'advisory'
        AND objid = ${1_746_381_001}
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `);

    expect(rows).toHaveLength(0);
  }, 5_000);

  const report = deferred<HistoryCleanupReport>();
  const runner = startVaultHistoryCleanup(true, resource, objects, report.resolve)!;

  try {
    const result = await report.promise;

    return result;
  } finally {
    await runner.stop();
  }
}

it.each(['rotating', 'stale epoch', 'stale generation', 'uncovered'] as const)(
  'retains old history with a %s checkpoint state',
  async (condition) => {
    const room = await historyScope();
    const tracked = track(room.target.scopeId);

    if (condition !== 'uncovered') {
      await room.checkpoint();
    }

    await tracked.age(31);

    const registry = eq(keyScopes.scopeId, room.target.scopeId);

    if (condition === 'rotating') {
      // Hold the epoch fixed so an epoch check cannot mask a missing phase check.
      await resource.db.update(keyScopes).set({ phase: 'rotating' }).where(registry);
    } else if (condition === 'stale generation') {
      // Isolate current-generation verification from the independent epoch check.
      await resource.db.update(keyScopes).set({ generation: 2 }).where(registry);
    } else if (condition === 'stale epoch') {
      const proof = await request(room.owner, room.target, identity());
      const membership = await membershipHead(room.owner, room.target);
      const approval = await transition(room.signer, membership, {
        kind: 'approve',
        memberKind: 'device',
        proof,
        delivery: deliver(proof),
      });

      await expect(room.owner.call(`${room.path}/devices/approve`, 'POST', approval)).resolves.toMatchObject({
        status: 200,
      });
    }

    await expect(pass()).resolves.toMatchObject({ scopes: 1, events: 0, tombstones: 0, objects: 0, failures: 0 });

    await expect(tracked.events()).resolves.toHaveLength(2);

    await expect(tracked.floor()).resolves.toEqual([{ cursor: 0 }]);

    await expect(tracked.queue()).resolves.toEqual([]);
  },
  30_000,
);

it('keeps fresh events and receipts and retries an interrupted S3 delete after SQL compaction', async () => {
  const room = await historyScope();
  const { scopeId } = room.target;
  const tracked = track(scopeId);

  await room.checkpoint();

  await tracked.age(31, room.initialHead.cursor);

  await tracked.age(29, room.head.cursor);

  const receiptScope = eq(opaqueCommands.scopeId, scopeId);

  await resource.db
    .update(opaqueCommands)
    .set({ createdAt: new Date(Date.now() - 32 * retentionDayMs) })
    .where(receiptScope);

  const [old, current] = await tracked.events();
  const storedKey = (envelope: unknown) => `vault-backups/${scopeId}/${backupReferenceSchema.parse(envelope).id}`;
  const s3 = backupS3Client(s3Endpoint);
  const abandoned = randomUUID();
  const abandonedKey = `vault-backups/${scopeId}/${abandoned}`;
  const upload = await s3('PUT', abandonedKey, 'synthetic abandoned upload');

  await upload.body?.cancel();

  await resource.db.insert(backupReclamation).values({
    tenantId: room.target.tenantId,
    scopeId,
    domain: 'private-resources',
    id: abandoned,
  });

  const usage = () =>
    room.owner.call(`${room.path}/space-usage`, 'POST', {
      version: vaultSpaceUsageVersion,
      authorization: authorize(room.signer, room.first.key, 1, 'sync', {
        body: vaultSpaceUsageBody(vaultSpaceUsageVersion, room.owner.browserAuth.csrf),
      }),
    });

  await expect(usage()).resolves.toMatchObject({
    status: 200,
    body: { usedBytes: old.bytes + current.bytes * 2, historyCleanupEnabled: true },
  });

  const deleteOnce = vi.spyOn(backupObjects!, 'delete').mockRejectedValueOnce(new Error('synthetic_s3_unavailable'));

  try {
    await expect(pass()).resolves.toMatchObject({ scopes: 1, events: 1, objects: 0, failures: 1 });
  } finally {
    deleteOnce.mockRestore();
  }

  await expect(tracked.floor()).resolves.toEqual([{ cursor: 1 }]);

  await expect(tracked.events()).resolves.toMatchObject([{ cursor: 2 }]);

  await expect(usage()).resolves.toMatchObject({ body: { usedBytes: current.bytes * 2 } });

  await expect(tracked.queue()).resolves.toHaveLength(2);

  await expect(s3('GET', storedKey(old.envelope))).resolves.toMatchObject({ status: 200 });

  await expect(pass()).resolves.toMatchObject({ scopes: 1, events: 0, objects: 1, failures: 0 });

  await expect(s3('GET', storedKey(old.envelope))).rejects.toThrow('isolated_s3_request_failed');

  await expect(s3('GET', storedKey(current.envelope))).resolves.toMatchObject({ status: 200 });

  await expect(resource.db.select().from(opaqueCommands).where(receiptScope)).resolves.toHaveLength(2);

  await expect(tracked.queue()).resolves.toMatchObject([{ id: abandoned }]);

  await expect(s3('GET', abandonedKey)).resolves.toMatchObject({ status: 200 });
}, 30_000);

it('keeps leadership while waiting between passes and awaits a cancelled delete before releasing it', async () => {
  const firstScope = await historyScope();
  const secondScope = await historyScope();
  const rooms = [firstScope, secondScope].sort((a, b) => a.target.scopeId.localeCompare(b.target.scopeId));
  const [room, remaining] = rooms;
  const tracked = track(room.target.scopeId);

  for (const scope of rooms) {
    await scope.checkpoint();

    await track(scope.target.scopeId).age(31);
  }

  const entered = deferred<void>();
  const aborted = deferred<void>();
  const resume = deferred<void>();
  const objects = backupObjects!;
  const contenderDatabase = createDatabase(postgres.url);
  const reports = vi.fn<(counts: HistoryCleanupReport) => void>();
  const contenderReports = vi.fn<(counts: HistoryCleanupReport) => void>();
  const deleteObject = vi.fn<BackupObjects['delete']>(async (_key, signal) => {
    entered.resolve();
    signal!.addEventListener('abort', () => aborted.resolve(), { once: true });

    await resume.promise;

    signal!.throwIfAborted();
  });
  const leader = startVaultHistoryCleanup(true, resource, { ...objects, delete: deleteObject }, reports, 20)!;
  let contender: ReturnType<typeof startVaultHistoryCleanup>;

  try {
    await entered.promise;

    const concurrent = push(room.signer, room.first, {
      head: room.head,
      id: room.revised.writes[0].envelope.context.objectId,
      revision: 3,
    });

    await expect(room.publish(concurrent)).resolves.toMatchObject({ cursor: 3 });

    contender = startVaultHistoryCleanup(true, contenderDatabase, objects, contenderReports, 20);
    const stopped = vi.fn();
    const stopping = leader.stop().then(stopped);

    await aborted.promise;

    expect(stopped).not.toHaveBeenCalled();
    expect(contenderReports).not.toHaveBeenCalled();

    await expect(tracked.floor()).resolves.toEqual([{ cursor: room.head.cursor }]);

    await expect(track(remaining.target.scopeId).floor()).resolves.toEqual([{ cursor: 0 }]);

    resume.resolve();

    await stopping;

    await vi.waitFor(() => expect(contenderReports).toHaveBeenCalledWith(expect.objectContaining({ objects: 2 })));

    expect(deleteObject).toHaveBeenCalledOnce();
  } finally {
    resume.resolve();

    await leader.stop();

    await contender?.stop();

    await contenderDatabase.close();
  }
}, 30_000);

it('scrubs old tombstone ciphertext while keeping its revision fence', async () => {
  const room = await historyScope();
  const id = room.revised.writes[0].envelope.context.objectId;
  const tombstone = push(room.signer, room.first, { id, revision: 3, kind: 'tombstone', head: room.head });
  const head = await room.publish(tombstone);
  const tracked = track(room.target.scopeId);
  const units = eq(opaqueUnits.scopeId, room.target.scopeId);

  await room.checkpoint(head, tombstone);

  await tracked.age(31);

  await expect(pass()).resolves.toMatchObject({ events: 3, tombstones: 0, objects: 2 });

  await resource.db
    .update(opaqueUnits)
    .set({ updatedAt: new Date(Date.now() - 31 * retentionDayMs) })
    .where(units);

  const streamScope = eq(opaqueStreams.scopeId, room.target.scopeId);
  const [retained] = await resource.db.select().from(opaqueStreams).where(streamScope);

  await resource.db.update(opaqueStreams).set({ snapshotUnits: [] }).where(streamScope);

  await expect(pass()).resolves.toMatchObject({ events: 0, tombstones: 0, objects: 0 });

  await resource.db
    .update(opaqueStreams)
    .set({ snapshotUnits: retained.snapshotUnits, floorCheckpoint: 'A'.repeat(43) })
    .where(streamScope);

  await expect(pass()).resolves.toMatchObject({ events: 0, tombstones: 0, objects: 0 });

  await resource.db.update(opaqueStreams).set({ floorCheckpoint: retained.floorCheckpoint }).where(streamScope);

  await expect(pass()).resolves.toMatchObject({ events: 0, tombstones: 1, objects: 1 });

  await expect(resource.db.select().from(opaqueUnits).where(units)).resolves.toMatchObject([
    { revision: 3, tombstone: true, envelope: null, bytes: 0 },
  ]);
}, 30_000);

it.each(['frozen policy', 'deletion started'] as const)(
  'rechecks %s after discovery and before compaction',
  async (change) => {
    const room = await historyScope();
    const tracked = track(room.target.scopeId);

    await room.checkpoint();

    await tracked.age(31);

    const transaction = resource.db.transaction.bind(resource.db);
    const interleave = vi.spyOn(resource.db, 'transaction').mockImplementationOnce(async (work, config) => {
      const selected = await transaction(work, config);

      if (change === 'frozen policy') {
        await resource.db
          .update(persistenceSchema.tenants)
          .set({ policyHash: frozenVaultPolicy })
          .where(eq(persistenceSchema.tenants.id, room.target.tenantId));
      } else {
        await resource.db
          .update(persistenceSchema.scopes)
          .set({ deletingBackup: true })
          .where(eq(persistenceSchema.scopes.id, room.target.scopeId));
      }

      return selected;
    });

    try {
      await expect(pass()).resolves.toMatchObject({ scopes: 1, events: 0, objects: 0, failures: 0 });

      await expect(tracked.events()).resolves.toHaveLength(2);
    } finally {
      interleave.mockRestore();
    }
  },
  30_000,
);

it('leaves reclamation durable if deletion begins between the S3 request and acknowledgement', async () => {
  const room = await historyScope();
  const tracked = track(room.target.scopeId);

  await room.checkpoint();

  await tracked.age(31);

  const objects = backupObjects!;

  await expect(
    pass({
      ...objects,
      delete: async (key, signal) => {
        await objects.delete(key, signal);

        await resource.db
          .update(persistenceSchema.scopes)
          .set({ deletingBackup: true })
          .where(eq(persistenceSchema.scopes.id, room.target.scopeId));
      },
    }),
  ).resolves.toMatchObject({ events: 2, objects: 0, failures: 0 });

  await expect(tracked.queue()).resolves.toHaveLength(2);

  await expect(pass()).resolves.toMatchObject({ scopes: 0, events: 0, objects: 0 });
}, 30_000);

it('reports a discovery database error and retries on the next pass', async () => {
  const transaction = vi.spyOn(resource.db, 'transaction').mockRejectedValueOnce(new Error('synthetic_scan_error'));
  const reports = vi.fn<(result: HistoryCleanupReport) => void>();
  const runner = startVaultHistoryCleanup(true, resource, backupObjects, reports, 30)!;

  try {
    await vi.waitFor(() => expect(reports).toHaveBeenNthCalledWith(1, expect.objectContaining({ failures: 1 })));

    await vi.waitFor(() => expect(reports).toHaveBeenCalledWith(expect.objectContaining({ failures: 0 })));
  } finally {
    await runner.stop();

    transaction.mockRestore();
  }
}, 30_000);

it('advances past a failing scope and visits more scopes on a later pass', async () => {
  const rooms: Awaited<ReturnType<typeof historyScope>>[] = [];

  for (let count = 0; count < 5; count++) {
    const room = await historyScope();

    await room.checkpoint();

    await track(room.target.scopeId).age(31);

    rooms.push(room);
  }

  rooms.sort((a, b) => a.target.scopeId.localeCompare(b.target.scopeId));
  const first = rooms[0];
  const last = rooms.at(-1)!;

  await resource.db
    .update(opaqueEvents)
    .set({ previousCheckpoint: 'A'.repeat(43) })
    .where(and(eq(opaqueEvents.scopeId, first.target.scopeId), eq(opaqueEvents.cursor, 1)));

  const reports = vi.fn<(result: HistoryCleanupReport) => void>();
  const runner = startVaultHistoryCleanup(true, resource, backupObjects, reports, 20)!;

  try {
    await vi.waitFor(() =>
      expect(reports).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          scopes: 1,
          failures: 0,
          events: 2,
        }),
      ),
    );

    expect(reports).toHaveBeenNthCalledWith(1, expect.objectContaining({ scopes: 4, failures: 1, events: 6 }));

    await expect(track(first.target.scopeId).floor()).resolves.toEqual([{ cursor: 0 }]);

    await expect(track(last.target.scopeId).floor()).resolves.toEqual([{ cursor: 2 }]);
  } finally {
    await runner.stop();
  }
}, 30_000);

it('excludes another process until the leader gives up its database session', async () => {
  const cwd = fileURLToPath(new URL('../../../../../', import.meta.url));
  const script = `
    import { Pool } from 'pg';
    import { drizzle } from 'drizzle-orm/node-postgres';
    import api from './dist/apps/web/api/app.js';
    const pool = new Pool({ connectionString: process.env.FIXTURE_DATABASE });
    const db = drizzle({ client: pool });
    const objects = api.createBackupObjects(process.env);
    const runner = api.startVaultHistoryCleanup(true, { db, pool, close: () => pool.end() }, objects, (report) => {
      process.send(report);
    });
    process.on('disconnect', async () => {
      await runner.stop();
      await pool.end();
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: {
      NODE_ENV: 'test',
      FIXTURE_DATABASE: postgres.url,
      PRIVATE_S3_ENDPOINT: s3Endpoint,
      PRIVATE_S3_ACCESS_KEY: 'visomi_s3_test',
      PRIVATE_S3_SECRET_KEY: 'synthetic-s3-test-password',
      PRIVATE_S3_BUCKET: backupBucket,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = once(child, 'exit');
  let contender: ReturnType<typeof startVaultHistoryCleanup>;

  try {
    const [report] = await Promise.race([once(child, 'message'), exited]);

    expect(report).toMatchObject({ scopes: 0, failures: 0 });

    const room = await historyScope();

    await room.checkpoint();

    await track(room.target.scopeId).age(31);

    const reports = vi.fn<(result: HistoryCleanupReport) => void>();

    contender = startVaultHistoryCleanup(true, resource, backupObjects, reports, 20);

    await delay(100);

    expect(reports).not.toHaveBeenCalled();

    await expect(track(room.target.scopeId).floor()).resolves.toEqual([{ cursor: 0 }]);

    child.disconnect();

    await expect(exited).resolves.toEqual([0, null]);

    await vi.waitFor(() => expect(reports).toHaveBeenCalledWith(expect.objectContaining({ events: 2 })));
  } finally {
    if (child.connected) {
      child.disconnect();
    }

    await exited;

    await contender?.stop();
  }
}, 30_000);
