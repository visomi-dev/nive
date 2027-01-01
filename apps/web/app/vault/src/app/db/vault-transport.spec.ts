import { emptyLedger, splitPersonalLedger } from '@nive/finance';
import {
  assistantJobKeyKind,
  assistantJobKeyReaderOffer,
  createOperationId,
  dataEnvelopeSchema,
  syncCheckpointMessage,
  syncStateUnit,
  syncBatchSchema,
  type SyncStateMembership,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { encodeBytes, type DeviceCustody, type ReplicaStorage } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { vaultLocalKey } from './vault-contracts';
import type { VaultRoster } from './example-membership';
import { openReplicaObject, sameReplicaObject, vaultReplica } from './vault-transport';

async function fixture(objectBackup?: true, signedState = false) {
  const tenantId = crypto.randomUUID();
  const scopeId = crypto.randomUUID();
  const binding: WrappingContext = {
    key: { ...vaultLocalKey({ product: 'synthetic-example', tenantId, scopeId }), generation: 1 },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    method: 'passkey-prf',
    use: 'personal' as const,
    methodId: 'AQ',
    origin: 'https://synthetic.example.test',
  };
  const head = { cursor: 0, checkpoint: null };
  const envelope = dataEnvelopeSchema.parse({
    format: 'visomi.data',
    version: 2,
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
  const pending = syncBatchSchema.parse({
    protocol: 2,
    operationId,
    writes: [{ expectedRevision: 0, envelope }],
    head,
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
    snapshot: vi.fn(async () => [syncStateUnit(envelope)]),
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
    ...(signedState && {
      membership: (): SyncStateMembership => ({
        head: {
          key: binding.key,
          ownerId: binding.ownerId,
          pin: { epoch: 1, checkpoint: encodeBytes(new Uint8Array(32)) },
          members: new Map(),
          previouslyEnrolled: new Set(),
          rotating: false,
        },
        records: [],
      }),
    }),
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
    protocol: 2,
    generation: 1,
    epoch: 1,
    phase: 'ready',
    writerAccepted: 0,
    head: committed,
    events: [{ ...committed, previousCheckpoint: null, envelope }],
    more: false,
  };

  return { binding, replica, storage, vault, sign, readEnvelope, pending, page, head };
}

it('reports job-key reading on a backed v2 pull and binds it to the device proof', async () => {
  const f = await fixture(true);

  f.vault.mockResolvedValue(f.page);

  await f.replica.pull();

  const offer = [2, assistantJobKeyReaderOffer];
  const bytes = new TextEncoder().encode(
    JSON.stringify(['pull', offer, 0, null, 100, 'synthetic-csrf', 'writer-state']),
  );
  const digest = await crypto.subtle.digest('SHA-256', bytes);

  expect(f.vault).toHaveBeenCalledExactlyOnceWith(
    '/fixture/sync/pull',
    {
      protocols: offer,
      head: f.head,
      limit: 100,
      writerState: true,
      authorization: expect.objectContaining({ bodyHash: encodeBytes(new Uint8Array(digest)) }),
    },
    expect.any(AbortSignal),
  );

  expect(f.storage.commit).toHaveBeenCalledOnce();
});

it.each([undefined, 0, 1, 3])('rejects a pull with selected protocol %s before using its page', async (protocol) => {
  const f = await fixture();

  f.vault.mockResolvedValue({ ...f.page, protocol });

  await expect(f.replica.pull()).rejects.toMatchObject({ code: 'unsupported-version' });

  expect(f.readEnvelope).not.toHaveBeenCalled();
  expect(f.storage.commit).not.toHaveBeenCalled();
});

it('offers signed state and publishes the requested checkpoint for a backed Vault', async () => {
  const f = await fixture(true, true);

  f.vault.mockResolvedValueOnce({ ...f.page, checkpointRequested: true }).mockResolvedValueOnce(f.page.head);

  await f.replica.pull();

  expect(f.vault).toHaveBeenNthCalledWith(
    1,
    '/fixture/sync/pull',
    expect.objectContaining({ writerState: true, signedState: true }),
    expect.any(AbortSignal),
  );

  expect(f.vault).toHaveBeenNthCalledWith(
    2,
    '/fixture/sync/checkpoint',
    expect.objectContaining({
      head: f.page.head,
      membershipCheckpoint: expect.any(String),
      stateDigest: expect.any(String),
      authorization: expect.objectContaining({ epoch: 1, action: 'sync' }),
    }),
    expect.any(AbortSignal),
  );
});

it('retries the stored v2 outbox as signed and checks the receipt before pulling or acknowledging it', async () => {
  const f = await fixture();

  f.vault
    .mockResolvedValueOnce({ ...f.page.head, protocol: 1 })
    .mockResolvedValueOnce({ ...f.page.head, protocol: 2 })
    .mockResolvedValueOnce(f.page);

  await expect(f.replica.flush()).rejects.toMatchObject({ code: 'unavailable' });

  expect(f.vault).toHaveBeenCalledOnce();
  expect(f.storage.commit).not.toHaveBeenCalled();
  expect(f.storage.acknowledged).not.toHaveBeenCalled();

  await f.replica.flush();

  expect(f.vault.mock.calls.map(([path, body]) => [path, body])).toEqual([
    ['/fixture/sync/push', { ...f.pending, protocols: [2] }],
    ['/fixture/sync/push', { ...f.pending, protocols: [2] }],
    [
      '/fixture/sync/pull',
      {
        protocols: [2, assistantJobKeyReaderOffer],
        head: f.head,
        limit: 25,
        writerState: true,
        authorization: expect.objectContaining({ target: f.pending.writes[0].envelope.context.target }),
      },
    ],
  ]);

  expect(f.sign).toHaveBeenCalledTimes(1);
  expect(f.storage.acknowledged).toHaveBeenCalledExactlyOnceWith(expect.any(String), f.pending.operationId);
});

it('rejects a flush if another operation is now queued', async () => {
  const f = await fixture();

  await expect(f.replica.flush(false, createOperationId(crypto))).rejects.toMatchObject({
    code: 'revision-conflict',
  });

  expect(f.vault).not.toHaveBeenCalled();
  expect(f.storage.acknowledged).not.toHaveBeenCalled();
});

it('installs the block layout when a synchronized index has the same contents as the local draft', () => {
  const ledger = emptyLedger();
  const local = { text: JSON.stringify(ledger), revision: 3 };
  const synced = { ...local, layout: splitPersonalLedger(ledger, () => crypto.randomUUID()) };

  expect(sameReplicaObject(local, synced)).toBe(false);
  expect(sameReplicaObject(synced, structuredClone(synced))).toBe(true);
});

it('keeps a selectable job object out of the browser vault view without opening it as text', async () => {
  const { binding, pending } = await fixture(true);
  const [write] = pending.writes;
  const objectId = '33333333-3333-8333-8333-333333333333';
  const envelope = dataEnvelopeSchema.parse({
    ...write.envelope,
    context: { ...write.envelope.context, objectId, kind: assistantJobKeyKind },
  });
  const readTextEnvelope = vi.fn<VaultSession['readTextEnvelope']>();
  const result = await openReplicaObject(binding, { readTextEnvelope }, objectId, envelope);

  expect(result).toEqual({ text: null, revision: 0 });
  expect(readTextEnvelope).not.toHaveBeenCalled();
});
