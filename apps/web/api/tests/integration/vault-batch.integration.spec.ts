/* eslint-disable max-lines -- Batch scenarios share one signed vault and backup fixture. */
import { setTimeout as delay } from 'node:timers/promises';

import { householdLedgerObjectId } from '@nive/household/access';
import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  createOperationId,
  exampleWorkspaceTargetSchema,
  maxSyncBatchWrites,
  serializeDataEnvelope,
  syncBatchBody,
  syncCheckpointMessage,
  syncHeadSchema,
  syncPageSchema,
  syncPushReceiptSchema,
  type SyncBatch,
  type SyncHead,
} from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { Access } from '../../src/access/service';
import { OpaqueSync } from '../../src/db/opaque';

import { household } from './support/household';
import {
  backupObjects,
  enableBackupObjects,
  fixture,
  grant,
  policy,
  resource,
  vaultNotice,
} from './support/persistence';
import {
  authorize,
  boot,
  deliver,
  digest,
  identity,
  membershipHead,
  push,
  signedPull,
  transition,
  vaultBase,
} from './support/vault';

let putsUntilFailure: number | undefined;
let storageLatency = 0;
let verificationUnavailable = false;
let beforeDelete: (() => Promise<void>) | undefined;
const deletes: string[] = [];

enableBackupObjects((objects) => ({
  ...objects,
  async delete(key) {
    deletes.push(key);

    const wait = beforeDelete;

    beforeDelete = undefined;

    await wait?.();

    await objects.delete(key);
  },
  async get(key, bytes) {
    if (verificationUnavailable) {
      throw new Error('synthetic_failed_verification');
    }

    await delay(storageLatency);

    return objects.get(key, bytes);
  },
  async put(key, body) {
    if (putsUntilFailure !== undefined && --putsUntilFailure === 0) {
      throw new Error('synthetic_failed_upload');
    }

    await delay(storageLatency);

    await objects.put(key, body);
  },
}));

const emptyHead = { cursor: 0, checkpoint: null };
const domain = 'private-resources';
const { opaqueEvents, opaqueUnits, opaqueCommands, backupStaging, backupReclamation } = vaultSchema;

function batch(
  device: ReturnType<typeof identity>,
  proof: Parameters<typeof push>[1],
  inputs: NonNullable<Parameters<typeof push>[2]>[],
  head: SyncHead = emptyHead,
  operationId = createOperationId(crypto),
): SyncBatch {
  let position = head;
  const writes = inputs.map((options) => {
    const { envelope, expectedRevision } = push(device, proof, { ...options, head: position });
    const cursor = position.cursor + 1;

    position = { cursor, checkpoint: digest(syncCheckpointMessage(cursor, position.checkpoint, envelope)) };

    return { envelope, expectedRevision };
  });
  const body = { protocol: 2 as const, operationId, writes, head };

  return {
    ...body,
    authorization: authorize(device, proof.key, 1, 'sync', { body: syncBatchBody(body), operationId }),
  };
}

function persisted(scopeId: string) {
  return Promise.all([
    resource.db.select().from(opaqueUnits).where(eq(opaqueUnits.scopeId, scopeId)),
    resource.db.select().from(opaqueEvents).where(eq(opaqueEvents.scopeId, scopeId)).orderBy(opaqueEvents.cursor),
    resource.db.select().from(opaqueCommands).where(eq(opaqueCommands.scopeId, scopeId)),
  ]);
}

it('appends contiguous authenticated history with one receipt and preserves v1 writes', async () => {
  const f = await fixture();
  const device = identity();
  const proof = await boot(f, device);
  const path = `${vaultBase(f.target)}/sync`;
  const v1 = push(device, proof);
  const first = await f.owner.call(`${path}/push`, 'POST', v1);
  const head = syncHeadSchema.parse(first.body);
  const value = batch(device, proof, [{}, { id: v1.envelope.context.objectId, revision: 2 }], head);
  const request = { ...value, protocols: [2, 1] };

  expect(first.status).toBe(200);

  const written = await f.owner.call(`${path}/push`, 'POST', request);

  expect(written.status).toBe(200);
  const receipt = syncPushReceiptSchema.parse(written.body);

  expect(receipt).toMatchObject({ protocol: 2, cursor: 3 });

  await expect(f.owner.call(`${path}/push`, 'POST', request)).resolves.toMatchObject({ status: 200, body: receipt });

  const changed = batch(device, proof, [{}, {}], head, value.operationId);

  await expect(f.owner.call(`${path}/push`, 'POST', changed)).resolves.toMatchObject({
    status: 409,
    body: { error: 'idempotency_conflict' },
  });

  const [units, events, commands] = await persisted(f.target.scopeId);

  expect(units).toHaveLength(2);
  expect(events.map(({ cursor }) => cursor)).toEqual([1, 2, 3]);
  expect(commands.map(({ cursor }) => cursor).sort()).toEqual([1, 3]);
  expect(vaultNotice).toHaveBeenCalledTimes(2);

  const read = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [1, 2], head, writerState: true });
  const pulled = await f.owner.call(`${path}/pull`, 'POST', read);
  const page = syncPageSchema.parse(pulled.body);

  expect(page).toMatchObject({ protocol: 2, writerAccepted: 3, head: { cursor: 3, checkpoint: receipt.checkpoint } });
  expect(page.events.map(({ envelope }) => envelope)).toEqual(value.writes.map(({ envelope }) => envelope));
  expect(page.events[1].previousCheckpoint).toBe(page.events[0].checkpoint);
});

it('publishes a personal index revision with its new block and retires the old block atomically', async () => {
  const f = await fixture();
  const device = identity();
  const proof = await boot(f, device);
  const path = `${vaultBase(f.target)}/sync/push`;
  const index = crypto.randomUUID();
  const initial = batch(device, proof, [{}, { id: index }]);
  const oldBlock = initial.writes[0].envelope.context.objectId;
  const written = await f.owner.call(path, 'POST', { ...initial, protocols: [2] });

  expect(written.status).toBe(200);

  const { cursor, checkpoint } = syncPushReceiptSchema.parse(written.body);
  const head = { cursor, checkpoint };
  const stale = batch(
    device,
    proof,
    [{}, { id: index, revision: 3 }, { id: oldBlock, revision: 2, kind: 'tombstone' }],
    head,
  );

  await expect(f.owner.call(path, 'POST', { ...stale, protocols: [2] })).resolves.toMatchObject({
    status: 409,
    body: { error: 'revision_conflict' },
  });

  const [before] = await persisted(f.target.scopeId);

  expect(before.find(({ id }) => id === oldBlock)?.tombstone).toBe(false);

  const updated = batch(
    device,
    proof,
    [{}, { id: index, revision: 2 }, { id: oldBlock, revision: 2, kind: 'tombstone' }],
    head,
  );

  await expect(f.owner.call(path, 'POST', { ...updated, protocols: [2] })).resolves.toMatchObject({ status: 200 });

  const [units] = await persisted(f.target.scopeId);

  expect(units.find(({ id }) => id === index)?.revision).toBe(2);
  expect(units.find(({ id }) => id === oldBlock)?.tombstone).toBe(true);
  const read = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [1, 2], head, writerState: true });
  const pulled = await f.owner.call(`${vaultBase(f.target)}/sync/pull`, 'POST', read);
  const page = syncPageSchema.parse(pulled.body);

  expect(page.events.map(({ envelope }) => envelope)).toEqual(updated.writes.map(({ envelope }) => envelope));
});

it('rejects the entire batch for a stale head, invalid chain, or one conflicting revision', async () => {
  const f = await fixture();
  const device = identity();
  const proof = await boot(f, device);
  const path = `${vaultBase(f.target)}/sync/push`;
  const stale = batch(device, proof, [{}, {}], { cursor: 1, checkpoint: digest('synthetic head') });

  await expect(f.owner.call(path, 'POST', stale)).resolves.toMatchObject({
    status: 409,
    body: { error: 'sync_conflict' },
  });

  const { writes, ...body } = batch(device, proof, [{}, {}]);
  const broken = { ...body, writes: [writes[1], writes[0]] };

  await expect(
    f.owner.call(path, 'POST', {
      ...broken,
      authorization: authorize(device, proof.key, 1, 'sync', {
        body: syncBatchBody(broken),
        operationId: body.operationId,
      }),
    }),
  ).resolves.toMatchObject({ status: 409, body: { error: 'sync_conflict' } });

  await expect(f.owner.call(path, 'POST', batch(device, proof, [{}, { revision: 2 }]))).resolves.toMatchObject({
    status: 409,
    body: { error: 'revision_conflict' },
  });

  await expect(persisted(f.target.scopeId)).resolves.toEqual([[], [], []]);

  expect(vaultNotice).not.toHaveBeenCalled();
});

it('checks the aggregate nonce budget and scope quota before publishing', async () => {
  const f = await fixture();
  const device = identity();
  const proof = await boot(f, device);
  const value = batch(device, proof, [{}, {}]);
  const access = new Access(resource.db, policy);

  const limited = new OpaqueSync(access, undefined, undefined, 2);
  const receipt = await limited.write(f.owner.actor, f.target, domain, value);
  const head = { cursor: receipt.cursor, checkpoint: receipt.checkpoint };

  await expect(limited.write(f.owner.actor, f.target, domain, value)).resolves.toEqual(receipt);

  await expect(limited.write(f.owner.actor, f.target, domain, batch(device, proof, [{}], head))).rejects.toMatchObject({
    code: 'nonce_budget_exhausted',
  });

  await resource.db
    .update(vaultSchema.keyScopes)
    .set({ nonceRotationRequired: false })
    .where(eq(vaultSchema.keyScopes.scopeId, f.target.scopeId));

  const quotaBatch = batch(device, proof, [{}, {}], head);
  const largest = Math.max(...quotaBatch.writes.map(({ envelope }) => serializeDataEnvelope(envelope).length));
  const scope = eq(opaqueEvents.scopeId, f.target.scopeId);
  const [first, second] = await resource.db.select().from(opaqueEvents).where(scope).orderBy(opaqueEvents.cursor);
  const maxScope = policy.domains.find((entry) => entry.domain === domain)!.quotas.maxScopeBytes;
  const eventBytes = maxScope - first.bytes - second.bytes * 2 - largest * 2;

  await resource.db
    .update(opaqueEvents)
    .set({ bytes: eventBytes })
    .where(eq(opaqueEvents.checkpoint, first.checkpoint));

  const before = await persisted(f.target.scopeId);
  const path = `${vaultBase(f.target)}/sync`;
  const capacity = (checkHead: SyncHead, bytes: number) =>
    signedPull(f.owner.browserAuth.csrf, device, proof.key, {
      protocol: 2,
      head: checkHead,
      capacity: { count: 2, bytes },
    });

  await expect(f.owner.call(`${path}/pull`, 'POST', capacity(emptyHead, 1))).resolves.toMatchObject({
    status: 409,
    body: { error: 'revision_conflict' },
  });

  await expect(f.owner.call(`${path}/pull`, 'POST', capacity(head, 1))).resolves.toMatchObject({
    status: 200,
    body: { head, events: [] },
  });

  await expect(f.owner.call(`${path}/pull`, 'POST', capacity(head, largest * 2))).resolves.toMatchObject({
    status: 413,
    body: { error: 'quota_exceeded' },
  });

  const response = await f.owner.call(`${path}/push`, 'POST', quotaBatch);

  expect(response).toMatchObject({ status: 413, body: { error: 'quota_exceeded' } });

  await expect(persisted(f.target.scopeId)).resolves.toEqual(before);
});

it('permits signed rotation when a batch needs more invocations than remain', async () => {
  const f = await fixture();
  const device = identity();
  const proof = await boot(f, device);
  const sync = new OpaqueSync(new Access(resource.db, policy), undefined, undefined, 2);
  const receipt = await sync.write(f.owner.actor, f.target, domain, push(device, proof));
  const head = { cursor: receipt.cursor, checkpoint: receipt.checkpoint };
  const before = await persisted(f.target.scopeId);

  await expect(sync.write(f.owner.actor, f.target, domain, batch(device, proof, [{}, {}], head))).rejects.toMatchObject(
    {
      code: 'nonce_budget_exhausted',
    },
  );

  await expect(persisted(f.target.scopeId)).resolves.toEqual(before);

  const registry = eq(vaultSchema.keyScopes.scopeId, f.target.scopeId);

  await expect(resource.db.select().from(vaultSchema.keyScopes).where(registry)).resolves.toMatchObject([
    { acceptedWrites: 1, nonceRotationRequired: true },
  ]);

  const membership = await membershipHead(f.owner, f.target);
  const rotation = await transition(device, membership, {
    kind: 'rotate',
    deliveries: [deliver(proof, 2, Buffer.alloc(32, 8))],
  });

  await expect(f.owner.call(`${vaultBase(f.target)}/devices/rotate`, 'POST', rotation)).resolves.toMatchObject({
    status: 200,
    body: { generation: 2, phase: 'ready' },
  });

  await expect(resource.db.select().from(vaultSchema.keyScopes).where(registry)).resolves.toMatchObject([
    { acceptedWrites: 0, nonceRotationRequired: false },
  ]);
});

it('requires delete access and enforces the Household rule on every batch member', async () => {
  const f = await fixture();
  const device = identity();
  const proof = await boot(f, device);
  const path = `${vaultBase(f.target)}/sync/push`;
  const value = batch(device, proof, [{}, { kind: 'tombstone' }]);

  await grant(f, 'viewer');

  await expect(f.member.call(path, 'POST', value)).resolves.toMatchObject({
    status: 403,
    body: { error: 'scope_access_denied' },
  });

  await expect(persisted(f.target.scopeId)).resolves.toEqual([[], [], []]);

  await expect(f.owner.call(path, 'POST', value)).resolves.toMatchObject({ status: 200 });

  const room = await household();
  const roomBatch = batch(room.signer, room.first, [{ id: householdLedgerObjectId }, {}]);

  await expect(room.owner.call(`${room.path}/sync/push`, 'POST', roomBatch)).resolves.toMatchObject({
    status: 403,
    body: { error: 'scope_access_denied' },
  });

  await expect(persisted(room.target.scopeId)).resolves.toEqual([[], [], []]);
});

it('refuses Household block saves, including index-only writes, while the switch is off', async () => {
  const { owner, path, target, signer, first } = await household();
  const value = batch(signer, first, [{ id: householdLedgerObjectId }]);
  const { authorization: _authorization, ...single } = value;
  const body = { ...single, householdBlocks: true as const };
  const authorization = authorize(signer, first.key, 1, 'sync', {
    body: syncBatchBody(body),
    operationId: body.operationId,
  });

  await expect(owner.call(`${path}/sync/push`, 'POST', { ...body, authorization })).resolves.toMatchObject({
    status: 403,
    body: { error: 'scope_access_denied' },
  });

  for (const id of [householdLedgerObjectId, crypto.randomUUID()]) {
    const tombstone = batch(signer, first, [{ id, kind: 'tombstone' }]);

    await expect(owner.call(`${path}/sync/push`, 'POST', tombstone)).resolves.toMatchObject({ status: 403 });
  }

  await expect(persisted(target.scopeId)).resolves.toEqual([[], [], []]);
});

it('keeps partially uploaded batches private and reclaims all expired reservations', async () => {
  const f = await fixture();
  const created = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const device = identity();
  const proof = await boot({ ...f, target }, device);
  const path = vaultBase(target);
  const value = batch(device, proof, [{}, {}, {}]);
  const scope = eq(backupStaging.scopeId, target.scopeId);

  putsUntilFailure = 3;

  try {
    await expect(f.owner.call(`${path}/sync/push`, 'POST', value)).resolves.toMatchObject({
      status: 503,
      body: { error: 'vault_backup_unavailable' },
    });
  } finally {
    putsUntilFailure = undefined;
  }

  await expect(persisted(target.scopeId)).resolves.toEqual([[], [], []]);

  const [staged] = await resource.db.select().from(backupStaging).where(scope);
  const key = `vault-backups/${target.scopeId}/${staged.id}`;
  const wire = serializeDataEnvelope(value.writes[0].envelope);

  expect(staged.additionalIds).toHaveLength(2);

  await expect(backupObjects!.get(key, Buffer.byteLength(wire))).resolves.toBe(wire);

  const additionalKey = `vault-backups/${target.scopeId}/${staged.additionalIds[0]}`;
  const secondWire = serializeDataEnvelope(value.writes[1].envelope);

  await expect(backupObjects!.get(additionalKey, Buffer.byteLength(secondWire))).resolves.toBe(secondWire);

  await resource.db
    .update(backupStaging)
    .set({ expiresAt: new Date(0) })
    .where(scope);

  deletes.length = 0;

  await expect(f.owner.call(`${path}/maintenance`, 'POST', { limit: 1 })).resolves.toMatchObject({
    status: 200,
    body: { abandonedObjects: 1 },
  });

  expect(deletes).toEqual([additionalKey]);

  await expect(backupObjects!.get(additionalKey, Buffer.byteLength(secondWire))).rejects.toBeDefined();

  await expect(backupObjects!.get(key, Buffer.byteLength(wire))).resolves.toBe(wire);

  await expect(resource.db.select().from(backupStaging).where(scope)).resolves.toMatchObject([
    { id: staged.id, additionalIds: [staged.additionalIds[1]] },
  ]);

  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    release = resolve;
  });

  beforeDelete = () => {
    entered();

    return finish;
  };

  const racingCleanup = f.owner.call(`${path}/maintenance`, 'POST', { limit: 2 });

  try {
    await Promise.race([started, racingCleanup]);

    await expect(f.owner.call(`${path}/maintenance`, 'POST', { limit: 2 })).resolves.toMatchObject({
      status: 200,
      body: { abandonedObjects: 2 },
    });
  } finally {
    release();
  }

  await expect(racingCleanup).resolves.toMatchObject({ status: 200, body: { abandonedObjects: 0 } });

  await expect(backupObjects!.get(key, Buffer.byteLength(wire))).rejects.toBeDefined();

  await expect(resource.db.select().from(backupStaging).where(scope)).resolves.toEqual([]);

  await expect(f.owner.call(`${path}/sync/push`, 'POST', value)).resolves.toMatchObject({
    status: 200,
    body: { cursor: 3, protocol: 2 },
  });

  const read = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [2], head: emptyHead, limit: 100 });
  const page = await f.owner.call(`${path}/sync/pull`, 'POST', read);

  expect(syncPageSchema.parse(page.body).events.map(({ envelope }) => envelope)).toEqual(
    value.writes.map(({ envelope }) => envelope),
  );

  await expect(resource.db.select().from(backupStaging).where(scope)).resolves.toEqual([]);
}, 30_000);

it.each(['retry', 'delete'] as const)('reclaims all expired staged IDs on vault %s', async (action) => {
  const f = await fixture();
  const created = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const device = identity();
  const proof = await boot({ ...f, target }, device);
  const path = vaultBase(target);
  const pushPath = `${path}/sync/push`;
  const value = batch(device, proof, [{}, {}, {}]);
  const scope = eq(backupStaging.scopeId, target.scopeId);

  putsUntilFailure = 3;

  try {
    await expect(f.owner.call(pushPath, 'POST', value)).resolves.toMatchObject({ status: 503 });
  } finally {
    putsUntilFailure = undefined;
  }

  const [staged] = await resource.db.select().from(backupStaging).where(scope);

  await resource.db
    .update(backupStaging)
    .set({ expiresAt: new Date(0) })
    .where(scope);

  deletes.length = 0;

  const response = await (action === 'retry'
    ? f.owner.call(pushPath, 'POST', value)
    : f.owner.call(`/vault/workspaces/${target.tenantId}/${target.scopeId}`, 'DELETE', {
        confirmScopeId: target.scopeId,
      }));

  expect(response.status).toBe(200);
  const ids = [...staged.additionalIds, staged.id].sort();
  const keys = ids.map((id) => `vault-backups/${target.scopeId}/${id}`);
  const queue = eq(backupReclamation.scopeId, target.scopeId);

  if (action === 'retry') {
    expect(deletes).toEqual([]);

    const queued = await resource.db.select({ id: backupReclamation.id }).from(backupReclamation).where(queue);

    expect(queued.map(({ id }) => id).sort()).toEqual(ids);

    await expect(f.owner.call(`${path}/maintenance`, 'POST', { limit: 3 })).resolves.toMatchObject({
      status: 200,
      body: { publishedObjects: 3 },
    });

    const read = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [1, 2], head: emptyHead });

    await expect(f.owner.call(`${path}/sync/pull`, 'POST', read)).resolves.toMatchObject({
      status: 200,
      body: { events: value.writes.map(({ envelope }) => expect.objectContaining({ envelope })) },
    });
  }

  expect(deletes.sort()).toEqual(keys);

  await expect(resource.db.select().from(backupStaging).where(scope)).resolves.toEqual([]);

  await expect(resource.db.select().from(backupReclamation).where(queue)).resolves.toEqual([]);
});

it('bounds expired upload retries while abandoned objects await reclamation', async () => {
  const f = await fixture();
  const created = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const device = identity();
  const proof = await boot({ ...f, target }, device);
  const path = vaultBase(target);
  const value = batch(device, proof, [{}, {}, {}]);
  const pushBackup = () => f.owner.call(`${path}/sync/push`, 'POST', value);
  const scope = eq(backupStaging.scopeId, target.scopeId);
  const stages = () => resource.db.select().from(backupStaging).where(scope);
  const queued = () =>
    resource.db.select().from(backupReclamation).where(eq(backupReclamation.scopeId, target.scopeId));
  const expire = () =>
    resource.db
      .update(backupStaging)
      .set({ expiresAt: new Date(0) })
      .where(scope);
  const unavailable = { status: 503, body: { error: 'vault_backup_unavailable' } };

  verificationUnavailable = true;

  try {
    await expect(pushBackup()).resolves.toMatchObject(unavailable);

    await expire();

    await expect(pushBackup()).resolves.toMatchObject(unavailable);
  } finally {
    verificationUnavailable = false;
  }

  await expire();

  const originalStage = await stages();

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await expect(pushBackup()).resolves.toMatchObject(unavailable);
  }

  await expect(stages()).resolves.toEqual(originalStage);

  await expect(queued()).resolves.toHaveLength(3);

  await expect(f.owner.call(`${path}/maintenance`, 'POST', { limit: 6 })).resolves.toMatchObject({
    status: 200,
    body: { abandonedObjects: 3, publishedObjects: 3 },
  });

  await expect(pushBackup()).resolves.toMatchObject({ status: 200, body: { cursor: 3, protocol: 2 } });
});

it.each(['cleanup', 'deletion'] as const)('keeps additional objects reclaimable during legacy %s', async (action) => {
  const f = await fixture();
  const created = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const scope = eq(backupStaging.scopeId, target.scopeId);
  const queue = eq(backupReclamation.scopeId, target.scopeId);
  const scopes = eq(persistenceSchema.scopes.id, target.scopeId);
  const [id, ...additionalIds] = Array.from({ length: 3 }, () => crypto.randomUUID());
  const prefix = `vault-backups/${target.scopeId}/`;
  const unrelated = `vault-backups/${crypto.randomUUID()}/${crypto.randomUUID()}`;
  const wire = 'synthetic-ciphertext';

  await resource.db.insert(backupStaging).values({
    ...target,
    id,
    additionalIds,
    ownerId: f.owner.actor.principal.id,
    operationId: createOperationId(crypto),
    bytes: wire.length,
    fingerprint: 'synthetic-fingerprint',
    expiresAt: action === 'cleanup' ? new Date(0) : new Date(Date.now() + 60_000),
  });

  await Promise.all([id, ...additionalIds].map((objectId) => backupObjects!.put(prefix + objectId, wire)));

  await backupObjects!.put(unrelated, wire);

  try {
    if (action === 'deletion') {
      // The older gateway freezes writes and gathers reclamation IDs before clearing its staging row.
      await resource.db.update(persistenceSchema.scopes).set({ deletingBackup: true }).where(scopes);
    } else {
      await backupObjects!.delete(prefix + id);

      await resource.db.delete(backupStaging).where(scope);
    }

    const queued = await resource.db.select({ id: backupReclamation.id }).from(backupReclamation).where(queue);

    expect(queued.map((row) => row.id).sort()).toEqual([...additionalIds].sort());

    if (action === 'deletion') {
      // Let the upload reservation expire, as required by the legacy deletion handler.
      await resource.db
        .update(backupStaging)
        .set({ expiresAt: new Date(0) })
        .where(scope);

      await Promise.all(
        [id, ...queued.map((row) => row.id)].map((objectId) => backupObjects!.delete(prefix + objectId)),
      );

      await resource.db.transaction(async (tx) => {
        await tx.delete(backupStaging).where(scope);

        await tx.delete(persistenceSchema.scopes).where(scopes);
      });
    } else {
      await expect(
        f.owner.call(`/vault/workspaces/${target.tenantId}/${target.scopeId}`, 'DELETE', {
          confirmScopeId: target.scopeId,
        }),
      ).resolves.toMatchObject({ status: 200 });
    }

    await expect(resource.db.select().from(backupReclamation).where(queue)).resolves.toEqual([]);

    for (const objectId of [id, ...additionalIds]) {
      await expect(backupObjects!.get(prefix + objectId, wire.length)).rejects.toMatchObject({ status: 503 });
    }

    await expect(backupObjects!.get(unrelated, wire.length)).resolves.toBe(wire);
  } finally {
    await backupObjects!.delete(unrelated);
  }
});

it('publishes a complete 64-object backup with successful but slow storage requests', async () => {
  const f = await fixture();
  const created = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const device = identity();
  const proof = await boot({ ...f, target }, device);
  const value = batch(
    device,
    proof,
    Array.from({ length: maxSyncBatchWrites }, () => ({})),
  );

  storageLatency = 3_000;

  try {
    await expect(f.owner.call(`${vaultBase(target)}/sync/push`, 'POST', value)).resolves.toMatchObject({
      status: 200,
      body: { cursor: maxSyncBatchWrites, protocol: 2 },
    });
  } finally {
    storageLatency = 0;
  }

  const [units, events] = await persisted(target.scopeId);

  expect(units).toHaveLength(maxSyncBatchWrites);
  expect(events).toHaveLength(maxSyncBatchWrites);

  await expect(
    resource.db.select().from(backupStaging).where(eq(backupStaging.scopeId, target.scopeId)),
  ).resolves.toEqual([]);
}, 45_000);
