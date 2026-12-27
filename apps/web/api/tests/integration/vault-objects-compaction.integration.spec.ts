import { randomUUID } from 'node:crypto';

import { householdLedgerObjectId } from '@nive/household/access';
import { vaultSchema } from '@visomi-stack/backend-db';
import { backupS3Client } from '@visomi-stack/dev-testing/s3';
import {
  exampleWorkspaceTargetSchema,
  membershipLogSchema,
  retentionDayMs,
  serializeDataEnvelope,
  syncRecoverySchema,
  syncStateUnit,
  verifyMembershipLog,
  type SyncHead,
} from '@visomi-stack/shared-db';
// This integration test exercises the production replica against the API recovery response.
// eslint-disable-next-line @nx/enforce-module-boundaries
import { SyncReplica, WebCryptoCipher, type ReplicaStorage } from '@visomi-stack/web-frontend-db';
import { and, asc, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { BackupPayloads, backupReferenceSchema } from '../../src/db/backup-payload';
import { membershipCrypto } from '../../src/db/device-proof';

import { household } from './support/household';
import { base, backupObjects, enableBackupObjects, fixture, resource, s3Endpoint } from './support/persistence';
import {
  pushHead,
  boot,
  deliver,
  identity,
  membershipHead,
  push,
  request,
  signedPull,
  signedState,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

async function objectScope(f: Awaited<ReturnType<typeof fixture>>) {
  const created = await f.owner.call(`${base(f.tenant)}/children`, 'POST', { kind: 'resource', objectBackup: true });

  expect(created.status).toBe(200);
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const path = vaultBase(target);
  const device = identity();
  const proof = await boot({ ...f, target }, device);
  const publish = async (write: ReturnType<typeof push>) => {
    const result = await f.owner.call(`${path}/sync/push`, 'POST', write);

    expect(result.status).toBe(200);

    return pushHead(result.body);
  };

  return { target, path, device, proof, publish };
}

const { opaqueEvents, opaqueStreams, opaqueUnits, backupReclamation } = vaultSchema;
const aged = () => new Date(Date.now() - 31 * retentionDayMs);
const storedKey = (scopeId: string, envelope: unknown) =>
  `vault-backups/${scopeId}/${backupReferenceSchema.parse(envelope).id}`;

it('keeps the Household ledger available at the signed floor', async () => {
  const { owner, target, path, signer, first } = await household();
  const id = householdLedgerObjectId;
  const publish = async (write: ReturnType<typeof push>) => {
    const result = await owner.call(`${path}/sync/push`, 'POST', write);

    expect(result.status).toBe(200);

    return pushHead(result.body);
  };
  const firstHead = await publish(push(signer, first, { id }));
  const second = push(signer, first, { id, head: firstHead, revision: 2 });
  const head = await publish(second);
  const membership = await membershipHead(owner, target);
  const state = await signedState(signer, membership, head, [second.writes[0].envelope]);
  const scope = eq(opaqueEvents.scopeId, target.scopeId);
  const [old, latest] = await resource.db.select().from(opaqueEvents).where(scope).orderBy(asc(opaqueEvents.cursor));

  await expect(owner.call(`${path}/sync/checkpoint`, 'POST', state)).resolves.toMatchObject({ status: 200 });

  await resource.db.update(opaqueEvents).set({ createdAt: aged() }).where(scope);

  await expect(owner.call(`${path}/maintenance`, 'POST', { limit: 2 })).resolves.toMatchObject({
    status: 200,
    body: { events: 2, publishedObjects: 1 },
  });

  const s3 = backupS3Client(s3Endpoint);

  await expect(s3('GET', storedKey(target.scopeId, old.envelope))).rejects.toThrow('isolated_s3_request_failed');

  await expect(s3('GET', storedKey(target.scopeId, latest.envelope))).resolves.toMatchObject({ status: 200 });

  const pulled = await owner.call(
    `${path}/sync/pull`,
    'POST',
    signedPull(owner.browserAuth.csrf, signer, first.key, {
      protocol: 2,
      head: { cursor: 0, checkpoint: null },
      signedState: true,
    }),
  );

  expect(pulled.status).toBe(200);
  expect(syncRecoverySchema.parse(pulled.body)).toMatchObject({
    floor: head,
    units: [syncStateUnit(second.writes[0].envelope)],
  });
}, 30_000);

it('compacts published objects through a signed checkpoint and retries S3 deletion after the floor commits', async () => {
  const f = await fixture();
  const { target, path, device, proof, publish } = await objectScope(f);
  const scope = eq(opaqueEvents.scopeId, target.scopeId);
  const history = () => resource.db.select().from(opaqueEvents).where(scope).orderBy(asc(opaqueEvents.cursor));
  const floor = async () => {
    const [row] = await resource.db.select().from(opaqueStreams).where(eq(opaqueStreams.scopeId, target.scopeId));

    return row;
  };
  const maintain = (limit: number) => f.owner.call(`${path}/maintenance`, 'POST', { limit });
  const checkpoint = (certificate: Awaited<ReturnType<typeof signedState>>) =>
    f.owner.call(`${path}/sync/checkpoint`, 'POST', certificate);
  const read = (head: SyncHead, reader = device, epoch = 1) =>
    f.owner.call(
      `${path}/sync/pull`,
      'POST',
      signedPull(f.owner.browserAuth.csrf, reader, proof.key, { protocol: 2, head, signedState: true }, { epoch }),
    );
  const s3 = backupS3Client(s3Endpoint);
  const readObject = async (key: string) => {
    const response = await s3('GET', key);

    return response.text();
  };
  const first = push(device, proof);
  const firstHead = await publish(first);
  const id = first.writes[0].envelope.context.objectId;
  const second = push(device, proof, { head: firstHead, revision: 2, id });
  const secondHead = await publish(second);
  const [firstEvent, secondEvent] = await history();
  const firstKey = storedKey(target.scopeId, firstEvent.envelope);
  const secondKey = storedKey(target.scopeId, secondEvent.envelope);

  await resource.db.update(opaqueEvents).set({ createdAt: aged() }).where(scope);

  await expect(maintain(10)).resolves.toMatchObject({ status: 200, body: { events: 0, publishedObjects: 0 } });

  await expect(floor()).resolves.toMatchObject({ floorCursor: 0 });

  await expect(readObject(firstKey)).resolves.toBe(serializeDataEnvelope(first.writes[0].envelope));

  await expect(read(secondHead)).resolves.toMatchObject({ body: { checkpointRequested: true } });

  const membership = await membershipHead(f.owner, target);
  const certificate = await signedState(device, membership, secondHead, [second.writes[0].envelope]);

  await expect(checkpoint(certificate)).resolves.toMatchObject({ status: 200, body: secondHead });

  const signed = await floor();

  expect(signed.snapshotUnits).toEqual([
    {
      objectId: id,
      revision: 2,
      generation: 1,
      envelope: secondEvent.envelope,
      bytes: secondEvent.bytes,
    },
  ]);

  await resource.db.update(opaqueStreams).set({ snapshotUnits: [] }).where(eq(opaqueStreams.scopeId, target.scopeId));

  await expect(maintain(10)).resolves.toMatchObject({ body: { events: 0, publishedObjects: 0 } });

  await resource.db
    .update(opaqueStreams)
    .set({ snapshotUnits: signed.snapshotUnits })
    .where(eq(opaqueStreams.scopeId, target.scopeId));

  const unavailable = vi.spyOn(backupObjects!, 'delete').mockRejectedValueOnce(new Error('Synthetic S3 outage'));

  try {
    await expect(maintain(1)).resolves.toMatchObject({ status: 503, body: { error: 'vault_backup_unavailable' } });
  } finally {
    unavailable.mockRestore();
  }

  await expect(floor()).resolves.toMatchObject({ floorCursor: 1, floorCheckpoint: firstHead.checkpoint });

  await expect(history()).resolves.toMatchObject([{ cursor: 2 }]);

  await expect(readObject(firstKey)).resolves.toBe(serializeDataEnvelope(first.writes[0].envelope));

  const foreign = await fixture();
  const other = await objectScope(foreign);
  const foreignWrite = push(other.device, other.proof);

  await other.publish(foreignWrite);

  const [foreignEvent] = await resource.db
    .select()
    .from(opaqueEvents)
    .where(eq(opaqueEvents.scopeId, other.target.scopeId));
  const foreignKey = storedKey(other.target.scopeId, foreignEvent.envelope);

  await expect(f.owner.call(`${other.path}/maintenance`, 'POST', { limit: 100 })).resolves.toMatchObject({
    status: 403,
  });

  await expect(
    f.owner.call(`${vaultBase({ ...target, scopeId: other.target.scopeId })}/maintenance`, 'POST', { limit: 100 }),
  ).resolves.toMatchObject({ status: 403 });

  const third = push(device, proof, { head: secondHead, revision: 3, id });
  const objects = backupObjects!;
  const remove = objects.delete.bind(objects);
  let entered!: () => void;
  let resume!: () => void;
  const deleting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const storage = vi.spyOn(objects, 'delete').mockImplementationOnce(async (key) => {
    entered();

    await paused;

    await remove(key);
  });
  const retried = maintain(1);

  try {
    await Promise.race([
      deleting,
      retried.then(() => {
        throw new Error('Expected a queued S3 delete');
      }),
    ]);

    await expect(floor()).resolves.toMatchObject({ floorCursor: 2, floorCheckpoint: secondHead.checkpoint });

    await publish(third);
  } finally {
    resume();
    storage.mockRestore();
  }

  await expect(retried).resolves.toMatchObject({ status: 200, body: { events: 1, publishedObjects: 1 } });

  const [thirdEvent] = await history();
  const thirdKey = storedKey(target.scopeId, thirdEvent.envelope);

  expect(thirdEvent.cursor).toBe(3);

  await expect(s3('GET', firstKey)).rejects.toThrow('isolated_s3_request_failed');

  await expect(readObject(secondKey)).resolves.toBe(serializeDataEnvelope(second.writes[0].envelope));

  await expect(readObject(thirdKey)).resolves.toBe(serializeDataEnvelope(third.writes[0].envelope));

  await expect(readObject(foreignKey)).resolves.toBe(serializeDataEnvelope(foreignWrite.writes[0].envelope));

  const reader = identity(device.encryption);
  const readerProof = await request(f.owner, target, reader);
  const approval = await transition(device, membership, {
    kind: 'approve',
    proof: readerProof,
    memberKind: 'device',
    delivery: deliver(readerProof),
  });

  await expect(f.owner.call(`${path}/devices/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

  const roster = await f.owner.call(`${path}/devices`);
  const log = membershipLogSchema.parse((roster.body as { membership?: unknown }).membership);
  const current = await verifyMembershipLog(
    membershipCrypto,
    log,
    { epoch: 2, checkpoint: approval.next },
    proof.ownerId,
    proof.key,
  );
  const pin = { cursor: 0, checkpoint: null, epoch: 0, generation: 0 };
  const commit = vi.fn<ReplicaStorage['commit']>();
  const cipher = new WebCryptoCipher(globalThis.crypto);
  const dataKey = await cipher.importDataKey(Buffer.alloc(32, 7));
  const replica = new SyncReplica('synthetic-object-replica', proof.key, proof.key.scope, {
    store: {
      pin: async () => pin,
      commit,
      snapshot: async () => [syncStateUnit(third.writes[0].envelope)],
      unit: vi.fn(),
      revision: vi.fn(),
      enqueue: vi.fn(),
      pending: vi.fn(),
      requiresRebase: vi.fn(),
      acknowledged: vi.fn(),
      resolve: vi.fn(),
    },
    transport: {
      pull: async (head) => {
        const result = await read(head, reader, 2);

        expect(result.status).toBe(200);

        return result.body;
      },
      push: vi.fn(),
    },
    digest: membershipCrypto.digest,
    authenticate: async (envelope) => {
      await cipher.open(dataKey, envelope.context, envelope);
    },
    checkpoints: {
      crypto: membershipCrypto,
      membership: () => ({ head: current, records: log.records }),
      deviceId: reader.id,
      publish: vi.fn(),
    },
  });

  await replica.pull(true);

  expect(commit).toHaveBeenCalledExactlyOnceWith(
    'synthetic-object-replica',
    pin,
    { cursor: 3, checkpoint: thirdEvent.checkpoint, epoch: 2, generation: 1 },
    [expect.objectContaining({ cursor: 3, envelope: third.writes[0].envelope })],
    expect.objectContaining({ units: [syncStateUnit(second.writes[0].envelope)] }),
  );

  const thirdHead = { cursor: 3, checkpoint: thirdEvent.checkpoint };
  const refreshed = await signedState(device, current, thirdHead, [third.writes[0].envelope]);
  const get = objects.get.bind(objects);
  const replacesCheckpoint = vi.spyOn(objects, 'get').mockImplementationOnce(async (key, bytes) => {
    const wire = await get(key, bytes);

    await expect(checkpoint(refreshed)).resolves.toMatchObject({ status: 200 });

    return wire;
  });

  try {
    await expect(read({ cursor: 0, checkpoint: null }, reader, 2)).resolves.toMatchObject({
      status: 409,
      body: { error: 'sync_history_expired' },
    });
  } finally {
    replacesCheckpoint.mockRestore();
  }

  const interrupted = vi
    .spyOn(BackupPayloads.prototype, 'acknowledge')
    .mockRejectedValueOnce(new Error('Synthetic interrupted acknowledgement'));

  try {
    await expect(maintain(1)).resolves.toMatchObject({ status: 503 });
  } finally {
    interrupted.mockRestore();
  }

  await expect(s3('GET', secondKey)).rejects.toThrow('isolated_s3_request_failed');

  await expect(maintain(1)).resolves.toMatchObject({ status: 200, body: { events: 0, publishedObjects: 1 } });

  await expect(readObject(thirdKey)).resolves.toBe(serializeDataEnvelope(third.writes[0].envelope));

  await resource.db.update(opaqueEvents).set({ createdAt: aged() }).where(scope);

  await expect(maintain(1)).resolves.toMatchObject({ status: 200, body: { events: 1, publishedObjects: 0 } });

  await expect(history()).resolves.toEqual([]);

  await expect(
    f.owner.call(`/vault/workspaces/${target.tenantId}/${target.scopeId}`, 'DELETE', {
      confirmScopeId: target.scopeId,
    }),
  ).resolves.toMatchObject({ status: 200 });

  await expect(s3('GET', thirdKey)).rejects.toThrow('isolated_s3_request_failed');

  await expect(readObject(foreignKey)).resolves.toBe(serializeDataEnvelope(foreignWrite.writes[0].envelope));
}, 30_000);

it('rejects a checkpoint for different ciphertext and bounds reads of malformed object snapshots', async () => {
  const f = await fixture();
  const { target, path, device, proof, publish } = await objectScope(f);
  const written = push(device, proof);
  const head = await publish(written);
  const membership = await membershipHead(f.owner, target);
  const different = push(device, proof, { id: written.writes[0].envelope.context.objectId });
  const wrong = await signedState(device, membership, head, [different.writes[0].envelope]);
  const signed = await signedState(device, membership, head, [written.writes[0].envelope]);
  const checkpoint = (certificate: typeof signed) => f.owner.call(`${path}/sync/checkpoint`, 'POST', certificate);
  const conflict = { status: 409, body: { error: 'sync_checkpoint_conflict' } };

  await expect(checkpoint(wrong)).resolves.toMatchObject(conflict);

  const scope = eq(opaqueUnits.scopeId, target.scopeId);
  const [unit] = await resource.db.select().from(opaqueUnits).where(scope);
  const reads = vi.spyOn(backupObjects!, 'get');

  try {
    await resource.db.update(opaqueUnits).set({ bytes: 1_500_000 }).where(scope);

    await expect(checkpoint(signed)).resolves.toMatchObject(conflict);

    await resource.db.update(opaqueUnits).set({ bytes: unit.bytes }).where(scope);

    await resource.db
      .insert(opaqueUnits)
      .values(Array.from({ length: 48 }, () => ({ ...unit, id: randomUUID(), bytes: 1_410_000 })));

    await expect(checkpoint(signed)).resolves.toMatchObject(conflict);

    expect(reads).not.toHaveBeenCalled();
  } finally {
    reads.mockRestore();
  }
});

it('retains an object-backed tombstone until the fence is eligible for scrubbing', async () => {
  const f = await fixture();
  const { target, path, device, proof, publish } = await objectScope(f);
  const first = push(device, proof);
  const firstHead = await publish(first);
  const id = first.writes[0].envelope.context.objectId;
  const deletion = push(device, proof, { head: firstHead, revision: 2, id, kind: 'tombstone' });
  const head = await publish(deletion);
  const maintain = () => f.owner.call(`${path}/maintenance`, 'POST', { limit: 2 });
  const membership = await membershipHead(f.owner, target);
  const proofState = await signedState(device, membership, head, [deletion.writes[0].envelope]);

  await expect(f.owner.call(`${path}/sync/checkpoint`, 'POST', proofState)).resolves.toMatchObject({ status: 200 });

  await resource.db.update(opaqueEvents).set({ createdAt: aged() }).where(eq(opaqueEvents.scopeId, target.scopeId));

  const unitScope = and(eq(opaqueUnits.scopeId, target.scopeId), eq(opaqueUnits.id, id));
  const units = () => resource.db.select().from(opaqueUnits).where(unitScope);
  const [tombstone] = await units();
  const key = storedKey(target.scopeId, tombstone.envelope);
  const s3 = backupS3Client(s3Endpoint);

  await expect(maintain()).resolves.toMatchObject({
    status: 200,
    body: { events: 2, tombstones: 0, publishedObjects: 1 },
  });

  const retained = await s3('GET', key);

  await expect(retained.text()).resolves.toBe(serializeDataEnvelope(deletion.writes[0].envelope));

  await resource.db.update(opaqueUnits).set({ updatedAt: aged() }).where(unitScope);

  await expect(maintain()).resolves.toMatchObject({
    status: 200,
    body: { events: 0, tombstones: 1, publishedObjects: 1 },
  });

  await expect(s3('GET', key)).rejects.toThrow('isolated_s3_request_failed');

  await expect(units()).resolves.toMatchObject([{ id, revision: 2, tombstone: true, envelope: null, bytes: 0 }]);

  await expect(
    resource.db.select().from(backupReclamation).where(eq(backupReclamation.scopeId, target.scopeId)),
  ).resolves.toEqual([]);

  const genesis = { cursor: 0, checkpoint: null };
  const recovered = await f.owner.call(
    `${path}/sync/pull`,
    'POST',
    signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocol: 2, head: genesis, signedState: true }),
  );

  expect(recovered.status).toBe(200);
  expect(syncRecoverySchema.parse(recovered.body).units).toEqual([syncStateUnit(deletion.writes[0].envelope)]);
}, 30_000);
