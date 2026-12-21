import { householdLedgerObjectId } from '@nive/household/access';
import { vaultSchema } from '@visomi-stack/backend-db';
import {
  createOperationId,
  exampleWorkspaceTargetSchema,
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
import { authorize, boot, digest, identity, push, signedPull, vaultBase } from './support/vault';

let putsUntilFailure: number | undefined;

enableBackupObjects((objects) => ({
  ...objects,
  async put(key, body) {
    if (putsUntilFailure !== undefined && --putsUntilFailure === 0) {
      throw new Error('synthetic_failed_upload');
    }

    await objects.put(key, body);
  },
}));

const emptyHead = { cursor: 0, checkpoint: null };
const domain = 'private-resources';
const { opaqueEvents, opaqueUnits, opaqueCommands, backupStaging } = vaultSchema;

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

  await expect(
    new OpaqueSync(access, undefined, undefined, 1).write(f.owner.actor, f.target, domain, value),
  ).rejects.toMatchObject({ code: 'nonce_budget_exhausted' });

  await expect(persisted(f.target.scopeId)).resolves.toEqual([[], [], []]);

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
  const response = await f.owner.call(`${vaultBase(f.target)}/sync/push`, 'POST', quotaBatch);

  expect(response).toMatchObject({ status: 413, body: { error: 'quota_exceeded' } });

  await expect(persisted(f.target.scopeId)).resolves.toEqual(before);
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

it('keeps partially uploaded batches private and reclaims all expired reservations', async () => {
  const f = await fixture();
  const created = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const device = identity();
  const proof = await boot({ ...f, target }, device);
  const path = vaultBase(target);
  const value = batch(device, proof, [{}, {}]);
  const scope = eq(backupStaging.scopeId, target.scopeId);

  putsUntilFailure = 2;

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

  expect(staged.additionalIds).toHaveLength(1);

  await expect(backupObjects!.get(key, Buffer.byteLength(wire))).resolves.toBe(wire);

  await resource.db
    .update(backupStaging)
    .set({ expiresAt: new Date(0) })
    .where(scope);

  await expect(f.owner.call(`${path}/maintenance`, 'POST', { limit: 1 })).resolves.toMatchObject({
    status: 200,
    body: { abandonedObjects: 1 },
  });

  await expect(backupObjects!.get(key, Buffer.byteLength(wire))).rejects.toBeDefined();

  await expect(resource.db.select().from(backupStaging).where(scope)).resolves.toEqual([]);

  await expect(f.owner.call(`${path}/sync/push`, 'POST', value)).resolves.toMatchObject({
    status: 200,
    body: { cursor: 2, protocol: 2 },
  });

  const read = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [2], head: emptyHead, limit: 100 });
  const page = await f.owner.call(`${path}/sync/pull`, 'POST', read);

  expect(syncPageSchema.parse(page.body).events.map(({ envelope }) => envelope)).toEqual(
    value.writes.map(({ envelope }) => envelope),
  );

  await expect(resource.db.select().from(backupStaging).where(scope)).resolves.toEqual([]);
}, 30_000);
