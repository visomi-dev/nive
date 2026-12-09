import {
  createOperationId,
  dataEnvelopeSchema,
  syncCheckpointMessage,
  syncWriteSchema,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { encodeBytes, type DeviceCustody, type ReplicaStorage } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { vaultLocalKey } from './vault-contracts';
import type { VaultRoster } from './example-membership';
import { vaultReplica } from './vault-transport';

async function fixture(objectBackup?: true) {
  const tenantId = crypto.randomUUID();
  const scopeId = crypto.randomUUID();
  const binding: WrappingContext = {
    key: { ...vaultLocalKey({ tenantId, scopeId }), generation: 1 },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    method: 'passkey-prf',
    methodId: 'AQ',
    origin: 'https://synthetic.example.test',
  };
  const head = { cursor: 0, checkpoint: null };
  const envelope = dataEnvelopeSchema.parse({
    format: 'visomi.data',
    version: 1,
    algorithm: 'A256GCM',
    nonce: encodeBytes(new Uint8Array(12)),
    ciphertext: encodeBytes(new Uint8Array(17)),
    context: {
      key: binding.key,
      target: binding.key.scope,
      objectId: scopeId,
      schemaVersion: 1,
      revision: 1,
      kind: 'record',
      previousCheckpoint: null,
    },
  });
  const operationId = createOperationId(crypto);
  const signature = encodeBytes(new Uint8Array(64));
  const pending = syncWriteSchema.parse({
    protocol: 1,
    operationId,
    expectedRevision: 0,
    head,
    envelope,
    authorization: {
      key: binding.key,
      target: binding.key.scope,
      deviceId: binding.deviceId,
      operationId,
      epoch: 1,
      action: 'sync',
      bodyHash: encodeBytes(new Uint8Array(32)),
      signature,
    },
  });
  const readEnvelope = vi.fn<VaultSession['readEnvelope']>();
  const vault = vi.fn<DatabaseHttp['vault']>();
  const sign = vi.fn<DeviceCustody['sign']>(async (action) => ({ ...action, signature }));
  const storage = {
    pin: vi.fn(async () => ({ ...head, generation: 1, epoch: 1 })),
    commit: vi.fn<ReplicaStorage['commit']>(),
    unit: vi.fn<ReplicaStorage['unit']>(),
    revision: vi.fn(async () => 0),
    requiresRebase: vi.fn(async () => false),
    enqueue: vi.fn<ReplicaStorage['enqueue']>(),
    pending: vi.fn(async () => pending),
    acknowledged: vi.fn<ReplicaStorage['acknowledged']>(),
    resolve: vi.fn<ReplicaStorage['resolve']>(),
  };
  const registry: VaultRoster = {
    key: binding.key,
    epoch: 1,
    phase: 'ready',
    membership: { ownerId: binding.ownerId, records: [] },
    devices: [],
    objectBackup,
  };
  const replica = vaultReplica({
    api: { vault },
    session: { token: async () => 'synthetic-csrf' },
    path: '/fixture',
    crypto,
    custody: { ready: true, sign },
    binding,
    registry: () => registry,
    vault: { readEnvelope, writer: () => ({ reconcile: vi.fn(async () => undefined) }) },
    storage,
    minimumEpoch: 1,
    current: vi.fn(),
  });
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(syncCheckpointMessage(1, null, envelope)),
  );
  const committed = { cursor: 1, checkpoint: encodeBytes(new Uint8Array(digest)) };
  const page = {
    protocol: 1,
    generation: 1,
    epoch: 1,
    phase: 'ready',
    writerAccepted: 0,
    head: committed,
    events: [{ ...committed, previousCheckpoint: null, envelope }],
    more: false,
  };

  return { replica, storage, vault, sign, readEnvelope, pending, page, head };
}

it('offers v1 on a backed pull and binds the offer to the device proof', async () => {
  const f = await fixture(true);

  f.vault.mockResolvedValue(f.page);

  await f.replica.pull();

  const bytes = new TextEncoder().encode(JSON.stringify(['pull', [1], 0, null, 100, 'synthetic-csrf', 'writer-state']));
  const digest = await crypto.subtle.digest('SHA-256', bytes);

  expect(f.vault).toHaveBeenCalledExactlyOnceWith(
    '/fixture/sync/pull',
    {
      protocols: [1],
      head: f.head,
      limit: 100,
      writerState: true,
      authorization: expect.objectContaining({ bodyHash: encodeBytes(new Uint8Array(digest)) }),
    },
    expect.any(AbortSignal),
  );

  expect(f.storage.commit).toHaveBeenCalledOnce();
});

it.each([undefined, 0, 2])('rejects a pull with selected protocol %s before using its page', async (protocol) => {
  const f = await fixture();

  f.vault.mockResolvedValue({ ...f.page, protocol });

  await expect(f.replica.pull()).rejects.toMatchObject({ code: 'unsupported-version' });

  expect(f.readEnvelope).not.toHaveBeenCalled();
  expect(f.storage.commit).not.toHaveBeenCalled();
});

it('retries the stored v1 outbox as signed and checks the receipt before pulling or acknowledging it', async () => {
  const f = await fixture();

  f.vault
    .mockResolvedValueOnce({ ...f.page.head, protocol: 2 })
    .mockResolvedValueOnce({ ...f.page.head, protocol: 1 })
    .mockResolvedValueOnce(f.page);

  await expect(f.replica.flush()).rejects.toMatchObject({ code: 'unsupported-version' });

  expect(f.vault).toHaveBeenCalledOnce();
  expect(f.storage.commit).not.toHaveBeenCalled();
  expect(f.storage.acknowledged).not.toHaveBeenCalled();

  await f.replica.flush();

  expect(f.vault.mock.calls.map(([path, body]) => [path, body])).toEqual([
    ['/fixture/sync/push', { ...f.pending, protocols: [1] }],
    ['/fixture/sync/push', { ...f.pending, protocols: [1] }],
    [
      '/fixture/sync/pull',
      {
        protocols: [1],
        head: f.head,
        limit: 25,
        writerState: true,
        authorization: expect.objectContaining({ target: f.pending.envelope.context.target }),
      },
    ],
  ]);

  expect(f.sign).toHaveBeenCalledTimes(1);
  expect(f.storage.acknowledged).toHaveBeenCalledExactlyOnceWith(expect.any(String), f.pending.operationId);
});
