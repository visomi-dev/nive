/* eslint-disable max-lines -- The resource scenarios share a signed membership and replica fixture. */
import {
  addAccount,
  emptyLedger,
  parseLedger,
  personalLedgerObjectId,
  postMovement,
  renameAccount,
  splitPersonalLedger,
} from '@nive/finance';
import { createHouseholdLedger, householdLedgerObjectId, splitHouseholdLedger } from '@nive/household';
import { DOCUMENT } from '@angular/common';
import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute } from '@angular/router';
import { encodeBytes, membershipCrypto, replicaId, type PendingWrite } from '@visomi-stack/web-frontend-db';
import { IndexedDbReplicaStorage, type IndexedDbVaultStorage } from '@visomi-stack/web-frontend-db/storage';
import {
  VaultError,
  createOperationId,
  dataEnvelopeSchema,
  deviceProofMessage,
  membershipMessage,
  membershipRecipient,
  nextMembership,
  syncCheckpointMessage,
  syncWriteMembers,
  legacyVaultProduct,
  niveVaultProduct,
  vaultProductHeader,
  vaultProductProtocol,
  type VaultProduct,
  type DataEnvelope,
  type SyncBatch,
  type SyncEvent,
  type DeviceChallenge,
  type DeviceAction,
  type DeviceDelivery,
  type MembershipHead,
  type MembershipPayload,
  type MembershipPin,
  type VaultPasskeyUse,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { AuthHttp } from '@nive/web-angular/auth/shared/http';
import { Session } from '@nive/web-angular/auth/session/session';

import { DatabaseHttp } from '../shared/db/http';
import { ClientDatabase } from '../shared/db/database';
import { VaultSession } from '../shared/vault/vault-session';

import { forgetPersonalMembership } from './example-membership';
import { deviceDraftDigest, PersonalVaultDraft, personalVaultDraftKey } from './personal-vault-draft';
import { PendingUploadError, VaultResource, vaultWorkspaceUse } from './vault-resource';

afterEach(() => {
  TestBed.resetTestingModule();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function fixtureMembership(binding: WrappingContext, budgetRotation: boolean) {
  const runtime = membershipCrypto(crypto);
  const sign = async (key: CryptoKey, message: string) => {
    const bytes = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(message));

    return encodeBytes(new Uint8Array(bytes));
  };
  const member = async (deviceId: string) => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = await crypto.subtle.exportKey('spki', pair.publicKey);
    const challenge: DeviceChallenge = {
      format: 'visomi.device-enrollment',
      version: 1,
      key: { ...binding.key, generation: 1 },
      ownerId: binding.ownerId,
      deviceId,
      requestId: crypto.randomUUID(),
      challenge: encodeBytes(new Uint8Array(32)),
      expiresAt: '2026-11-28T12:00:00.000Z',
      keys: { signing: encodeBytes(new Uint8Array(publicKey)), encryption: encodeBytes(new Uint8Array(422)) },
    };
    const proof = await sign(pair.privateKey, deviceProofMessage(challenge));

    return { challenge, proof: { ...challenge, proof }, privateKey: pair.privateKey };
  };
  const primary = await member(binding.deviceId);
  const peer = await member(crypto.randomUUID());
  const delivery = async (recipient: DeviceChallenge, generation: number): Promise<DeviceDelivery> => {
    const addressed = await membershipRecipient(runtime, recipient, { ...binding.key, generation });

    return {
      format: 'visomi.device-key',
      version: 1,
      algorithm: 'RSA-OAEP-3072-SHA-256',
      binding: addressed,
      ciphertext: encodeBytes(new Uint8Array(384)),
    };
  };
  const signRecord = async (change: MembershipPayload['change'], head?: MembershipHead) => {
    const payload: MembershipPayload = {
      ownerId: binding.ownerId,
      signer: binding.deviceId,
      epoch: (head?.pin.epoch ?? 0) + 1,
      key: { ...binding.key, generation: change.kind === 'rotate' ? 2 : 1 },
      previous: head?.pin.checkpoint ?? null,
      change,
    };
    const next = await nextMembership(runtime, payload, head);
    const signature = await sign(primary.privateKey, membershipMessage(payload));

    return { head: next, record: { version: 2 as const, payload, next: next.pin.checkpoint, signature } };
  };
  const genesis = await signRecord({ kind: 'bootstrap', memberKind: 'device', proof: primary.proof });
  const shared = await delivery(peer.challenge, 1);
  const joined = await signRecord(
    {
      kind: 'approve',
      memberKind: 'device',
      proof: peer.proof,
      delivery: shared,
    },
    genesis.head,
  );
  const removed = await signRecord({ kind: 'revoke', deviceIds: [peer.challenge.deviceId] }, joined.head);
  const rotatedDelivery = await delivery(primary.challenge, 2);

  if (budgetRotation) {
    const rotated = await signRecord({ kind: 'rotate', deliveries: [rotatedDelivery] }, genesis.head);

    return {
      pin: genesis.head.pin,
      retiredDevice: peer.challenge.deviceId,
      keys: primary.challenge.keys,
      log: { ownerId: binding.ownerId, records: [genesis.record, rotated.record] },
    };
  }

  const rotated = await signRecord({ kind: 'rotate', deliveries: [rotatedDelivery] }, removed.head);

  return {
    pin: genesis.head.pin,
    retiredDevice: peer.challenge.deviceId,
    keys: primary.challenge.keys,
    log: { ownerId: binding.ownerId, records: [genesis.record, joined.record, removed.record, rotated.record] },
  };
}

async function fixture(
  generation = 1,
  schemaVersion = 1,
  backedSample = false,
  lostBootstrapReply = false,
  {
    budgetRotation = false,
    protocol = 2,
    objectId = '33333333-3333-4333-8333-333333333333',
    use = 'personal',
    product = legacyVaultProduct,
    tabStorage,
    ...routeData
  }: {
    offlinePersonal?: boolean;
    budgetRotation?: boolean;
    protocol?: 1 | 2;
    objectId?: string;
    use?: VaultPasskeyUse;
    product?: VaultProduct;
    tabStorage?: Storage;
  } = {},
) {
  const target = {
    product,
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeId: '22222222-2222-4222-8222-222222222222',
    objectId,
  };
  const binding: WrappingContext = {
    key: {
      product,
      domain: 'private-resources',
      scope: { kind: 'resource', tenantId: target.tenantId, groupId: null, resourceId: target.scopeId },
      generation: lostBootstrapReply ? 1 : 2,
    },
    ownerId: '44444444-4444-4444-8444-444444444444',
    deviceId: '55555555-5555-4555-8555-555555555555',
    method: 'passkey-prf',
    use: 'personal' as const,
    methodId: 'AQ',
    origin: 'https://synthetic.example.test',
  };
  const envelope = dataEnvelopeSchema.parse({
    format: 'visomi.data',
    version: 2,
    algorithm: 'A256GCM',
    nonce: encodeBytes(new Uint8Array(12)),
    ciphertext: encodeBytes(new Uint8Array(17)),
    context: {
      key: { ...binding.key, generation },
      target: binding.key.scope,
      objectId: target.objectId,
      schemaVersion,
      revision: 1,
      kind: 'record',
      previousCheckpoint: null,
    },
  });
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(syncCheckpointMessage(1, null, envelope)),
  );
  const checkpoint = encodeBytes(new Uint8Array(digest));
  const { keys, log, pin: genesisPin, retiredDevice } = await fixtureMembership(binding, budgetRotation);
  const epoch = lostBootstrapReply ? 1 : log.records.length;
  let pin = lostBootstrapReply ? undefined : genesisPin;
  const initial = { cursor: 0, checkpoint: null, generation: 1, epoch: 1 };
  const commit = vi.fn<IndexedDbReplicaStorage['commit']>(async (_id, _before, next) => {
    if (budgetRotation) {
      Object.assign(initial, next);
    }
  });
  const storage = {
    pin: vi.fn(async () => initial),
    hasVerifiedControl: vi.fn(async () => !lostBootstrapReply),
    commit,
    membershipPin: vi.fn(async () => pin),
    bootstrapPin: vi.fn(async () => genesisPin),
    advanceMembership: vi.fn(async (_id: string, _before: MembershipPin | undefined, next: MembershipPin) => {
      pin = next;
    }),
    advanceControl: vi.fn(async (_id: string, minimum: { epoch: number; generation: number }) => {
      initial.epoch = Math.max(initial.epoch, minimum.epoch);
      initial.generation = Math.max(initial.generation, minimum.generation);
    }),
    unit: vi.fn(async (_id: string, id: string) =>
      !lostBootstrapReply && id === envelope.context.objectId ? envelope : undefined,
    ),
    revision: vi.fn<IndexedDbReplicaStorage['revision']>(async () => 1),
    snapshot: vi.fn<IndexedDbReplicaStorage['snapshot']>(async () => [
      { objectId: target.objectId, revision: 1, generation, envelope },
    ]),
    pending: vi.fn<IndexedDbReplicaStorage['pending']>(async () => undefined),
    pendingSeen: vi.fn(async () => false),
    acknowledged: vi.fn<IndexedDbReplicaStorage['acknowledged']>(),
    requiresRebase: vi.fn(async () => false),
    enqueue: vi.fn<IndexedDbReplicaStorage['enqueue']>(),
    resolve: vi.fn<IndexedDbReplicaStorage['resolve']>(),
    removeLocalDrafts: vi.fn(async () => undefined),
    localDraft: vi.fn<IndexedDbReplicaStorage['localDraft']>(async () => undefined),
    saveLocalDraft: vi.fn<IndexedDbReplicaStorage['saveLocalDraft']>(),
    pendingEntry: vi.fn<IndexedDbReplicaStorage['pendingEntry']>(async () => undefined),
    close: vi.fn(),
  };

  vi.spyOn(IndexedDbReplicaStorage, 'open').mockResolvedValue(storage as unknown as IndexedDbReplicaStorage);
  const vaultStorage = {
    pinReplacement: vi.fn<IndexedDbVaultStorage['pinReplacement']>(async () => undefined),
    advancePinRetirements: vi.fn<IndexedDbVaultStorage['advancePinRetirements']>(async ({ expected, finished }) => ({
      ...expected,
      retirements: expected.retirements.filter(({ deviceId }) => !finished.has(deviceId)),
    })),
    close: vi.fn(),
  };
  const ready = signal(true);
  let unlocked = new AbortController();
  const invalidate = () => {
    unlocked.abort();
    unlocked = new AbortController();
  };
  const vault = {
    isOpen: ready,
    isSelected: vi.fn(() => true),
    cancellation: () => unlocked.signal,
    knownBindings: () => [binding],
    localBinding: vi.fn(async () => binding),
    localLatestBinding: vi.fn(async () => binding),
    canResume: vi.fn(() => true),
    withSelected: vi.fn(async () => undefined),
    pinReplacementStorage: () => vaultStorage,
    openedWithPrimary: vi.fn(() => true),
    requirePrimary: vi.fn(),
    resume: vi.fn(() => true),
    connect: vi.fn(async () => undefined),
    advanceGeneration: vi.fn<VaultSession['advanceGeneration']>(async () => undefined),
    device: vi.fn(async () => ({
      publicKeys: async () => keys,
      sign: vi.fn(async (action: Omit<DeviceAction, 'signature'>) => ({
        ...action,
        signature: encodeBytes(new Uint8Array(64)),
      })),
      ready: true,
      lock: vi.fn(),
      openMembership: vi.fn(async () => new Uint8Array(32)),
    })),
    ready,
    prepare: vi.fn<VaultSession['prepare']>(async (context) => ({ ...envelope, context })),
    writer: () => ({ begin: vi.fn(), reconcile: vi.fn(async () => undefined) }),
    readEnvelope: vi.fn(async () => undefined),
    readTextEnvelope: vi.fn<VaultSession['readTextEnvelope']>(async () => 'Synthetic object'),
    clearDisplay: vi.fn(),
    lock: vi.fn(invalidate),
    lockContext: vi.fn(invalidate),
    dropWaitingFor: vi.fn(),
    release: vi.fn(invalidate),
  };
  const api = {
    vault: vi.fn(async (path: string, _body?: { head: { cursor: number } }, _signal?: AbortSignal) => {
      if (path.endsWith('/recovery-deferral')) {
        return { approvedAt: null, eligible: false, serverTime: new Date().toISOString() };
      }

      if (path.endsWith('/devices')) {
        return {
          key: binding.key,
          epoch,
          phase: 'ready',
          membership: lostBootstrapReply ? { ...log, records: log.records.slice(0, 1) } : log,
          ...(backedSample ? { objectBackup: true as const } : {}),
          devices: [{ id: binding.deviceId, ownerId: binding.ownerId, ...keys, revokedAt: null }],
        };
      }

      const page = {
        protocol,
        generation: Math.max(binding.key.generation, generation),
        epoch,
        phase: 'ready',
        writerAccepted: 0,
        head: lostBootstrapReply ? { cursor: 0, checkpoint: null } : { cursor: 1, checkpoint },
        events:
          lostBootstrapReply || (budgetRotation && _body?.head.cursor === 1)
            ? []
            : [{ cursor: 1, checkpoint, previousCheckpoint: envelope.context.previousCheckpoint, envelope }],
        more: false,
      };

      if (path.endsWith('/sync/push')) {
        return { protocol, ...page.head };
      }

      return page;
    }),
  };

  const session = new AbortController();
  const operationVersion = signal(0);
  const forgetOfflineEligibility = vi.fn();
  const database = {
    replica: () => Promise.resolve(storage),
    volatileSendFailed: vi.fn(),
    volatileWrite: vi.fn(() => false),
    discardReplica: vi.fn(),
  };

  TestBed.configureTestingModule({
    providers: [
      VaultResource,
      { provide: vaultWorkspaceUse, useValue: use },
      {
        provide: Session,
        useValue: {
          user: signal({ id: binding.ownerId }),
          full: signal(true),
          operationVersion,
          cancellation: () => session.signal,
          forgetOfflineEligibility,
          token: async () => 'synthetic-csrf',
        },
      },
      {
        provide: DOCUMENT,
        useValue: { defaultView: { crypto, indexedDB: {}, localStorage: tabStorage } },
      },
      { provide: ActivatedRoute, useValue: { snapshot: { data: { backedSample, ...routeData } } } },
      { provide: DatabaseHttp, useValue: api },
      { provide: ClientDatabase, useValue: database },
      { provide: AuthHttp, useValue: {} },
      { provide: VaultSession, useValue: vault },
    ],
  });

  return {
    resource: TestBed.inject(VaultResource),
    api,
    storage,
    target,
    binding,
    envelope,
    vault,
    vaultStorage,
    retiredDevice,
    commit,
    initial,
    checkpoint,
    session,
    operationVersion,
    forgetOfflineEligibility,
    database,
  };
}

it.each(['return exit', 'sign-out', 'account change', 'explicit lock', 'vault change'] as const)(
  'discards a Household membership reply after %s',
  async (exit) => {
    const f = await fixture(1, 1, true, false, { use: 'household' });
    const request = new AbortController();
    let verificationStarted!: (signal: AbortSignal) => void;
    let finishVerification!: () => void;
    const verifying = new Promise<AbortSignal>((resolve) => {
      verificationStarted = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      finishVerification = resolve;
    });
    const read = f.api.vault.getMockImplementation()!;

    f.api.vault.mockImplementationOnce(async (path, body, requestSignal) => {
      const response = await read(path, body, requestSignal);

      verificationStarted(requestSignal!);

      await finish;

      return response;
    });

    const open = f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, {
      mode: 'verify',
      method: 'passkey-prf',
      returnRequest: request.signal,
    });
    const settled = expect(open).rejects.toBeDefined();
    const verificationSignal = await verifying;

    expect(f.resource.membership()).toBeNull();
    expect(f.resource.ready()).toBe(false);

    switch (exit) {
      case 'return exit':
        request.abort();
        break;
      case 'sign-out':
        f.session.abort();
        break;
      case 'account change':
        f.operationVersion.update((version) => version + 1);
        f.session.abort();
        break;
      case 'explicit lock':
        f.vault.lock();
        break;
      case 'vault change':
        f.resource.close();
        break;
    }

    expect(verificationSignal.aborted).toBe(true);
    finishVerification();

    await settled;

    expect(f.resource.membership()).toBeNull();
    expect(f.resource.object()).toBeNull();
    expect(f.storage.advanceControl).not.toHaveBeenCalled();
  },
);

async function householdFixture(format: 'legacy' | 'blocks' | 'empty', { blocksEnabled = false, generation = 2 } = {}) {
  const f = await fixture(generation, 1, true, false, {
    use: 'household',
    objectId: householdLedgerObjectId,
    protocol: 2,
  });
  const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    expenses: [
      {
        id: crypto.randomUUID(),
        date: '2026-01-01',
        payerId: owner.id,
        amountMinor: '400',
        description: 'Synthetic bills',
      },
    ],
  };
  const layout = splitHouseholdLedger(ledger, () => crypto.randomUUID());
  const units = new Map<string, DataEnvelope>();
  const texts = new Map<string, string>();
  const seal = (context: DataEnvelope['context'], text: string) => {
    const nonce = encodeBytes(crypto.getRandomValues(new Uint8Array(12)));

    texts.set(nonce, text);

    return { ...f.envelope, context, nonce };
  };
  const root = (text: string, revision = 1) => seal({ ...f.envelope.context, revision }, text);
  const block = ({ objectId, revision, text }: (typeof layout.units)[number]) =>
    seal({ ...f.envelope.context, objectId, revision }, text);
  const install = (envelope: DataEnvelope) => units.set(envelope.context.objectId, envelope);
  const indexText = JSON.stringify(layout.index);

  if (format === 'blocks') {
    install(root(indexText));
    layout.units.map(block).forEach(install);
  } else if (format === 'legacy') {
    install(root(JSON.stringify(ledger)));
  }

  const pullEvents: SyncEvent[] = [];
  const append = async (envelope: DataEnvelope) => {
    const last = pullEvents.at(-1);
    const cursor = (last?.cursor ?? f.initial.cursor) + 1;
    const previousCheckpoint = last?.checkpoint ?? f.initial.checkpoint;
    const next = { ...envelope, context: { ...envelope.context, previousCheckpoint } };
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(syncCheckpointMessage(cursor, previousCheckpoint, next)),
    );

    pullEvents.push({ cursor, checkpoint: encodeBytes(new Uint8Array(digest)), previousCheckpoint, envelope: next });
  };

  const pending = (value?: PendingWrite) => {
    f.storage.pending.mockResolvedValue(value);
    f.storage.pendingEntry.mockResolvedValue(value && { version: 2, value, seen: false });
  };

  f.storage.unit.mockImplementation(async (_id, id) => units.get(id));
  f.storage.revision.mockImplementation(async (_id, id) => units.get(id)?.context.revision ?? 0);
  f.storage.pin.mockImplementation(async () => ({ ...f.initial }));
  f.commit.mockImplementation(async (_id, _before, next, events) => {
    for (const event of events) {
      install(event.envelope);
    }

    Object.assign(f.initial, next);
  });

  f.storage.enqueue.mockImplementation(async (_id, value) => pending(value));
  f.storage.acknowledged.mockImplementation(async () => pending());
  f.storage.resolve.mockImplementation(async (_id, _operation, replacement) => pending(replacement ?? undefined));

  f.vault.prepare.mockImplementation(async (context, text) => seal(context, text));
  f.vault.readTextEnvelope.mockImplementation(async (envelope) => texts.get(envelope.nonce)!);

  const request = f.api.vault.getMockImplementation()!;

  f.api.vault.mockImplementation(async (path, body) => {
    if (path.endsWith('/push')) {
      const queued = await f.storage.pending('fixture');

      for (const { envelope } of syncWriteMembers(queued!)) {
        await append(envelope);
      }

      const { cursor, checkpoint } = pullEvents.at(-1)!;

      return { protocol: 2, cursor, checkpoint } as unknown as Awaited<ReturnType<typeof request>>;
    }

    const reply = await request(path, body);

    if (path.endsWith('/devices') && blocksEnabled) {
      return { ...reply, householdBlocks: true };
    }

    if (!path.endsWith('/pull') || !('events' in reply) || !reply.events) {
      return reply;
    }

    const events = pullEvents.filter(({ cursor }) => cursor > body!.head.cursor);
    const last = events.at(-1);

    return {
      ...reply,
      head: {
        cursor: last?.cursor ?? f.initial.cursor,
        checkpoint: last?.checkpoint ?? f.initial.checkpoint,
      },
      events,
    };
  });

  return { ...f, ledger, layout, units, root, block, install, append, pending, indexText };
}

it.each(['root', 'block'] as const)(
  'reports an unreadable Household %s on first open and prevents saving',
  async (bad) => {
    const f = await householdFixture('empty');

    if (bad === 'root') {
      f.install(f.root('Synthetic invalid JSON'));
    } else {
      await f.append(f.root(f.indexText));
    }

    await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'verify' });

    if (bad === 'block') {
      await expect(f.resource.synchronize(f.target, false)).rejects.toMatchObject({ code: 'corrupt' });
    }

    expect(f.resource.householdUnreadable()).toBe(true);
    expect(f.resource.object()?.household).toBeUndefined();
    expect(f.resource.ready()).toBe(true);
    expect(f.resource.membership()).not.toBeNull();
    expect(f.vault.release).toHaveBeenCalledOnce();

    await expect(f.resource.save(f.target, JSON.stringify(f.ledger), 1)).rejects.toMatchObject({ code: 'corrupt' });

    expect(f.storage.enqueue).not.toHaveBeenCalled();

    f.resource.lockScope();

    expect(f.resource.householdUnreadable()).toBe(false);
    expect(f.vault.lockContext).toHaveBeenCalledWith(f.binding);
  },
);

it.each([
  { failure: 'missing block', duringUnlock: false },
  { failure: 'corrupt envelope', duringUnlock: false },
  { failure: 'bad index on reopen', duringUnlock: true },
])('retains the last complete Household and pin after $failure', async ({ failure, duringUnlock }) => {
  const f = await householdFixture('blocks');

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const initial = { ...f.initial };
  const stored = [...f.units];
  const shown = f.resource.object();
  const blocks = f.layout.index.blocks.map((ref) => ({ ...ref, revision: 2 }));

  await f.append(f.root(JSON.stringify({ ...f.layout.index, blocks }), 2));

  if (failure === 'corrupt envelope') {
    f.vault.readEnvelope.mockRejectedValueOnce(new VaultError('corrupt'));
  }

  f.commit.mockClear();
  f.vault.release.mockClear();

  const result = duringUnlock
    ? f.resource.unlock(f.target, 'synthetic.example.test', false)
    : f.resource.synchronize(f.target, false);

  await expect(result).rejects.toMatchObject({ code: 'corrupt' });

  expect(f.commit).not.toHaveBeenCalled();
  expect(f.initial).toEqual(initial);
  expect([...f.units]).toEqual(stored);
  expect(f.resource.object()).toEqual(shown);
  expect(f.resource.ready()).toBe(true);
  expect(f.vault.release).toHaveBeenCalledTimes(duringUnlock ? 1 : 0);
  expect(f.resource.householdUnreadable()).toBe(false);
  expect(f.resource.synchronized()).toBe(false);
  expect(f.vault.readEnvelope).toHaveBeenLastCalledWith(expect.any(Object), false, 'candidate');
});

it.each([false, true])('handles a pending single write against Household v3 (already published: %s)', async (seen) => {
  const f = await householdFixture('blocks');

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const committed = f.units.get(householdLedgerObjectId);
  const operationId = crypto.randomUUID();
  const envelope = f.root(JSON.stringify(f.ledger), 2);
  const pending: PendingWrite = {
    protocol: 2,
    operationId,
    writes: [{ expectedRevision: 1, envelope }],
    head: { cursor: f.initial.cursor, checkpoint: f.initial.checkpoint },
    authorization: {
      key: envelope.context.key,
      deviceId: f.binding.deviceId,
      epoch: f.initial.epoch,
      operationId,
      target: f.binding.key.scope,
      action: 'sync',
      bodyHash: encodeBytes(new Uint8Array(32)),
      signature: encodeBytes(new Uint8Array(64)),
    },
  };

  f.pending(pending);
  f.storage.pendingSeen.mockResolvedValue(seen);

  await f.resource.synchronize(f.target);

  const replica = replicaId(f.binding.ownerId, f.binding.key, f.binding.key.scope);

  expect(f.api.vault.mock.calls.some(([path]) => path.endsWith('/push'))).toBe(false);
  expect(f.resource.object()?.household?.version).toBe(3);
  expect(f.units.get(householdLedgerObjectId)).toBe(committed);
  expect(f.resource.conflict()).toBe(!seen);
  expect(f.resource.pending()).toBe(!seen);

  if (seen) {
    expect(f.storage.acknowledged).toHaveBeenCalledExactlyOnceWith(replica, operationId);
  } else {
    expect(f.storage.acknowledged).not.toHaveBeenCalled();

    await expect(f.storage.pending(replica)).resolves.toEqual(pending);

    await f.resource.useSynchronized(f.target);

    expect(f.storage.resolve).toHaveBeenCalledExactlyOnceWith(replica, operationId, null, false);
    expect(f.units.get(householdLedgerObjectId)).toBe(committed);
    expect(f.resource.conflict()).toBe(false);
  }

  await expect(f.storage.pending(replica)).resolves.toBeUndefined();
});

it('keeps a pending first v3 Household save hidden until its blocks are committed', async () => {
  const f = await householdFixture('empty', { blocksEnabled: true });

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const operationId = crypto.randomUUID();
  const envelope = f.root(f.indexText);

  f.pending({
    protocol: 2,
    householdBlocks: true,
    operationId,
    head: { cursor: f.initial.cursor, checkpoint: f.initial.checkpoint },
    writes: [{ expectedRevision: 0, envelope }],
    authorization: {
      key: envelope.context.key,
      deviceId: f.binding.deviceId,
      epoch: f.initial.epoch,
      operationId,
      target: f.binding.key.scope,
      action: 'sync',
      bodyHash: encodeBytes(new Uint8Array(32)),
      signature: encodeBytes(new Uint8Array(64)),
    },
  });

  await f.resource.readObject(f.target);

  expect(f.resource.object()).toEqual({ text: null, revision: 0 });
  expect(f.resource.householdUnreadable()).toBe(false);
});

it.each(['stage', 'publish'] as const)('keeps and retries an unanswered Household %s batch', async (phase) => {
  const f = await householdFixture('empty', { blocksEnabled: true });

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const expenses =
    phase === 'stage'
      ? Array.from({ length: 65 }, (_, month) => ({
          ...f.ledger.expenses[0],
          id: crypto.randomUUID(),
          date: new Date(Date.UTC(2020, month, 1)).toISOString().slice(0, 10),
        }))
      : f.ledger.expenses;
  const text = JSON.stringify({ ...f.ledger, expenses });
  const request = f.api.vault.getMockImplementation()!;
  const push = vi.fn().mockRejectedValue(new HttpErrorResponse({ status: 0 }));
  const beforeWrite = vi.fn();
  const enqueue = f.storage.enqueue.getMockImplementation()!;

  f.storage.enqueue.mockImplementation(async (...args) => {
    args[3]?.current?.();

    await enqueue(...args);
  });

  f.storage.snapshot.mockImplementation(async () =>
    [...f.units.values()].map((envelope) => ({
      objectId: envelope.context.objectId,
      generation: envelope.context.key.generation,
      revision: envelope.context.revision,
      envelope,
    })),
  );

  f.api.vault.mockImplementation((path, body) => (path.endsWith('/push') ? push() : request(path, body)));

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const failed = expect(f.resource.save(f.target, text, 0, undefined, { beforeWrite })).rejects.toMatchObject({
      phase,
    });
    const attempts = vi.waitFor(() => expect(push).toHaveBeenCalledTimes(3), { timeout: 4500 });

    await attempts;

    await failed;
  } finally {
    vi.useRealTimers();
  }

  expect(beforeWrite).toHaveBeenCalledTimes(phase === 'publish' ? 1 : 0);

  const original = f.storage.enqueue.mock.lastCall![1];

  expect(f.resource.pending()).toBe(true);
  expect(f.resource.object()?.household).toBeUndefined();

  f.api.vault.mockImplementation(request);
  f.api.vault.mockClear();

  await f.resource.synchronize(f.target);

  const writes = f.api.vault.mock.calls.filter(([path]) => path.endsWith('/push'));

  expect(writes.map(([, body]) => body)).toEqual([{ ...original, protocols: [2] }]);
  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/pull'))).toHaveLength(1);
  expect(f.resource.pending()).toBe(false);

  if (phase === 'stage') {
    expect(f.resource.object()?.household).toBeUndefined();

    await f.resource.save(f.target, text, 0);

    const staged = f.storage.enqueue.mock.calls.flatMap(([, operation]) => syncWriteMembers(operation));
    const ids = staged.map(({ envelope }) => envelope.context.objectId);

    expect(new Set(ids).size).toBe(66);
    expect(ids).toHaveLength(66);
  }

  expect(f.resource.object()?.household?.expenses).toEqual(expenses);
});

it('reconciles an accepted Household publish whose response was lost and exact retry was rejected', async () => {
  const f = await householdFixture('blocks', { blocksEnabled: true });

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const update = { ...f.ledger, name: 'Synthetic accepted Household' };
  const request = f.api.vault.getMockImplementation()!;
  const unanswered = vi.fn(request).mockImplementationOnce(async (...args) => {
    await request(...args);

    return Promise.reject(new HttpErrorResponse({ status: 0 }));
  });

  unanswered.mockImplementation(() => Promise.reject(new HttpErrorResponse({ status: 0 })));
  f.api.vault.mockImplementation((path, body) =>
    path.endsWith('/push') ? unanswered(path, body) : request(path, body),
  );

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  try {
    const deferred = expect(f.resource.save(f.target, JSON.stringify(update), 1)).rejects.toMatchObject({
      phase: 'publish',
    });

    await vi.waitFor(() => expect(unanswered).toHaveBeenCalledTimes(3), { timeout: 4500 });

    await deferred;
  } finally {
    vi.useRealTimers();
  }

  const queued = f.storage.enqueue.mock.lastCall![1];
  const [{ envelope }] = syncWriteMembers(queued);

  expect(f.resource.object()?.household?.name).toBe(f.ledger.name);
  expect(f.resource.pending()).toBe(true);
  expect(f.storage.acknowledged).not.toHaveBeenCalled();

  f.storage.pendingSeen.mockImplementation(async () =>
    f.commit.mock.calls.some((call) => call[3].some((event) => event.envelope.nonce === envelope.nonce)),
  );

  f.api.vault
    .mockClear()
    .mockImplementation((path, body) =>
      path.endsWith('/push')
        ? Promise.reject(new HttpErrorResponse({ status: 409, error: { error: 'operation_expired' } }))
        : request(path, body),
    );

  await f.resource.synchronize(f.target);

  const calls = f.api.vault.mock.calls;
  const retry = calls.find(([path]) => path.endsWith('/push'));

  expect(calls.map(([path]) => path.split('/').at(-1))).toEqual(['devices', 'push', 'pull']);
  expect(retry?.[1]).toEqual({ ...queued, protocols: [2] });
  expect(unanswered.mock.calls.map(([, body]) => body)).toEqual(Array(3).fill({ ...queued, protocols: [2] }));
  expect(f.storage.acknowledged).toHaveBeenCalledExactlyOnceWith(expect.any(String), queued.operationId);
  expect(f.resource.object()?.household).toEqual({ ...update, version: 3 });
  expect(f.resource.pending()).toBe(false);
  expect(f.resource.conflict()).toBe(false);
});

it.each([
  { status: 413, code: 'quota_exceeded', message: 'household_storage_limit' },
  { status: 403, code: 'forbidden', message: undefined },
])('keeps a Household publish in the outbox after HTTP $status', async ({ status, code, message }) => {
  const f = await householdFixture('blocks', { blocksEnabled: true });

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const request = f.api.vault.getMockImplementation()!;
  const rejection = new HttpErrorResponse({ status, error: { error: code } });

  f.api.vault
    .mockClear()
    .mockImplementation((path, body) => (path.endsWith('/push') ? Promise.reject(rejection) : request(path, body)));

  const save = f.resource.save(f.target, JSON.stringify({ ...f.ledger, name: 'Synthetic rejected Household' }), 1);

  if (message) {
    await expect(save).rejects.toThrow(message);
  } else {
    await expect(save).rejects.toBe(rejection);
  }

  expect(f.api.vault.mock.calls.map(([path]) => path.split('/').at(-1))).toEqual(['push', 'pull']);
  expect(f.database.volatileSendFailed).toHaveBeenCalledWith(expect.any(String), false);
  expect(f.storage.acknowledged).not.toHaveBeenCalled();
  expect(f.resource.conflict()).toBe(true);
  expect(f.resource.pending()).toBe(true);
  expect(f.resource.syncQuotaRejected()).toBe(status === 413);
  expect(f.resource.object()?.household).toEqual({ ...f.ledger, version: 3 });
});

it.each(['scope_access_denied', 'device_approval_required'])(
  'discards a held Household edit as soon as its signed push returns %s',
  async (code) => {
    const f = await householdFixture('blocks', { blocksEnabled: true });

    await f.resource.unlock(f.target, 'synthetic.example.test', false);

    const request = f.api.vault.getMockImplementation()!;
    const denial = new HttpErrorResponse({ status: 403, error: { error: code } });

    f.database.volatileWrite.mockReturnValue(true);
    f.api.vault
      .mockClear()
      .mockImplementation((path, body) => (path.endsWith('/push') ? Promise.reject(denial) : request(path, body)));

    const save = f.resource.save(f.target, JSON.stringify({ ...f.ledger, name: 'Synthetic rejected Household' }), 1);

    await expect(save).rejects.toBeDefined();

    expect(f.api.vault.mock.calls.map(([path]) => path.split('/').at(-1))).toEqual(['push']);
    expect(f.database.discardReplica).toHaveBeenCalledExactlyOnceWith(f.binding.ownerId, f.binding.key);
    expect(f.vault.lockContext).toHaveBeenCalledWith(f.binding);
    expect(f.resource.object()).toBeNull();
  },
);

it('shows the reloaded Household after a signed publish loses a revision race', async () => {
  const f = await householdFixture('blocks', { blocksEnabled: true });

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const remote = { ...f.ledger, name: 'Synthetic synced Household' };

  await f.append(f.root(JSON.stringify({ ...f.layout.index, name: remote.name }), 2));

  const request = f.api.vault.getMockImplementation()!;

  f.api.vault.mockImplementation((path, body) =>
    path.endsWith('/push')
      ? Promise.reject(new HttpErrorResponse({ status: 409, error: { error: 'sync_conflict' } }))
      : request(path, body),
  );

  await expect(f.resource.save(f.target, JSON.stringify(f.ledger), 1)).rejects.toMatchObject({ status: 409 });

  expect(f.resource.conflict()).toBe(true);
  expect(f.resource.pending()).toBe(true);
  expect(f.resource.object()?.household?.name).toBe(remote.name);
  expect(f.resource.object()?.revision).toBe(2);
});

it.each([
  { format: 'empty', blocksEnabled: false, protocol: 2, version: 2 },
  { format: 'empty', blocksEnabled: true, protocol: 2, version: 3 },
  { format: 'legacy', blocksEnabled: true, protocol: 2, version: 2 },
  { format: 'blocks', blocksEnabled: true, protocol: 2, version: 3 },
] as const)(
  'saves a $format Household with the switch set to $blocksEnabled',
  async ({ format, blocksEnabled, protocol, version }) => {
    const f = await householdFixture(format, { blocksEnabled });

    await f.resource.unlock(f.target, 'synthetic.example.test', false);

    const update = { ...f.ledger, name: 'Synthetic renamed Household' };
    const beforeWrite = vi.fn();
    const enqueue = f.storage.enqueue.getMockImplementation()!;

    f.storage.enqueue.mockImplementation(async (...args) => {
      expect(beforeWrite).not.toHaveBeenCalled();
      args[3]?.current?.();

      await enqueue(...args);
    });

    f.api.vault.mockClear();

    const outcome = await f.resource.save(f.target, JSON.stringify(update), format === 'empty' ? 0 : 1, undefined, {
      beforeWrite,
    });

    expect(beforeWrite).toHaveBeenCalledOnce();

    if (version === 2) {
      await f.resource.synchronize(f.target);
    } else {
      expect(outcome).toBe('synchronized');
      expect(f.api.vault.mock.calls.map(([path]) => path.split('/').at(-1))).toEqual(['push', 'pull']);
    }

    const write = f.storage.enqueue.mock.lastCall![1];

    expect(write.protocol).toBe(protocol);
    expect(syncWriteMembers(write).at(-1)?.envelope.context.objectId).toBe(householdLedgerObjectId);
    expect(f.resource.object()?.household).toEqual({ ...update, version });

    if (!(format === 'blocks')) {
      return;
    }

    expect(syncWriteMembers(write)).toHaveLength(1);
    expect(f.resource.object()?.householdLayout?.index.blocks).toEqual(f.layout.index.blocks);
  },
);

it.each(['pull', 'push'])('keeps a pending legacy Household visible when %s fails', async (action) => {
  const f = await householdFixture('legacy');

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  await f.resource.save(f.target, JSON.stringify({ ...f.ledger, name: 'Synthetic pending Household' }), 1);

  const pending = f.resource.object()?.household;
  const request = f.api.vault.getMockImplementation()!;
  const offline = new TypeError('Synthetic network failure');
  const shownDuringRequest: (typeof pending)[] = [];

  f.api.vault.mockImplementation((path, body, abortSignal) => {
    if (path.endsWith(`/sync/${action}`)) {
      shownDuringRequest.push(f.resource.object()?.household);

      return Promise.reject(offline);
    }

    return request(path, body, abortSignal);
  });

  await expect(f.resource.synchronize(f.target)).rejects.toBe(offline);

  expect(shownDuringRequest).toEqual([pending]);
  expect(f.resource.object()?.household).toBe(pending);
  expect(f.resource.pending()).toBe(true);
});

it('publishes a Household edit after rotation with only a push and its confirmation pull', async () => {
  const f = await householdFixture('legacy', { generation: 1 });

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  await f.resource.save(f.target, JSON.stringify({ ...f.ledger, name: 'Synthetic post-rotation edit' }), 1);

  f.api.vault.mockClear();

  await f.resource.synchronize(f.target);

  const syncCalls = f.api.vault.mock.calls.filter(([path]) => path.includes('/sync/'));

  expect(syncCalls.map(([path]) => path.split('/').at(-1))).toEqual(['push', 'pull']);
  expect(syncCalls.map(([, body]) => body)).toEqual([
    expect.objectContaining({ authorization: expect.objectContaining({ key: f.binding.key }) }),
    expect.objectContaining({ writerState: true, authorization: expect.objectContaining({ key: f.binding.key }) }),
  ]);

  expect(f.resource.synchronized()).toBe(true);
});

it('holds a legacy edit when the server has advanced to a Household v3 root', async () => {
  const f = await householdFixture('legacy');

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  await f.resource.save(f.target, JSON.stringify({ ...f.ledger, name: 'Synthetic pending Household' }), 1);

  for (const block of f.layout.units) {
    await f.append(f.block(block));
  }

  await f.append(f.root(f.indexText, 2));

  const request = f.api.vault.getMockImplementation()!;

  f.api.vault
    .mockClear()
    .mockImplementation((path, body, abortSignal) =>
      path.endsWith('/sync/push')
        ? Promise.reject(new HttpErrorResponse({ status: 409, error: { error: 'sync_conflict' } }))
        : request(path, body, abortSignal),
    );

  await f.resource.synchronize(f.target);

  expect(
    f.api.vault.mock.calls.filter(([path]) => path.includes('/sync/')).map(([path]) => path.split('/').at(-1)),
  ).toEqual(['push', 'pull']);

  expect(f.resource.object()?.household?.version).toBe(3);
  expect(f.resource.pending()).toBe(true);
  expect(f.resource.conflict()).toBe(true);
  expect(f.storage.acknowledged).not.toHaveBeenCalled();
});

it.each(['blocks', 'legacy'] as const)('guards a Household save before sealing (%s)', async (format) => {
  const f = await householdFixture(format);

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const text = JSON.stringify({ ...f.ledger, name: 'Synthetic updated Household' });

  if (format === 'blocks') {
    await expect(f.resource.save(f.target, text, 1)).rejects.toThrow('household_read_only');

    expect(f.vault.prepare).not.toHaveBeenCalled();
    expect(f.storage.enqueue).not.toHaveBeenCalled();

    return;
  }

  await f.resource.save(f.target, text, 1);

  await f.resource.synchronize(f.target);

  expect(f.vault.prepare).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ objectId: householdLedgerObjectId, revision: 2 }),
    text,
  );

  expect(f.storage.enqueue).toHaveBeenCalledOnce();

  const [write] = f.storage.enqueue.mock.calls.map(([, pending]) => pending);
  const pushes = f.api.vault.mock.calls.filter(([path]) => path.endsWith('/push'));

  expect(write).toMatchObject({ protocol: 2, writes: [{ expectedRevision: 1 }] });
  expect(pushes.map(([, payload]) => payload)).toEqual([{ ...write, protocols: [2] }]);
  expect(f.resource.object()?.text).toBe(text);
});

async function personalBlocksFixture(generation = 2) {
  const f = await fixture(generation, 1, true, false, {
    protocol: 2,
    objectId: personalLedgerObjectId,
    budgetRotation: true,
  });
  const accountId = crypto.randomUUID();
  const account = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
  const expense = { accountId, kind: 'expense', date: '2026-01-01', amountMinor: '100', note: 'Synthetic' } as const;
  const ledger = postMovement(postMovement(account, crypto.randomUUID(), expense), crypto.randomUUID(), {
    ...expense,
    date: '2026-02-01',
  });
  const layout = splitPersonalLedger(ledger, () => crypto.randomUUID());
  const units = new Map([[personalLedgerObjectId, f.envelope]]);
  const texts = new Map([[f.envelope.nonce, JSON.stringify(layout.index)]]);

  const seal = (context: DataEnvelope['context'], text: string) => {
    const nonce = encodeBytes(crypto.getRandomValues(new Uint8Array(12)));

    texts.set(nonce, text);

    return { ...f.envelope, context, nonce };
  };

  for (const { reference, text } of layout.blocks) {
    const { objectId, revision } = reference;

    units.set(objectId, seal({ ...f.envelope.context, objectId, revision }, text));
  }

  f.storage.unit.mockImplementation(async (_id, objectId) => structuredClone(units.get(objectId)));
  f.storage.revision.mockImplementation(async (_id, objectId) => units.get(objectId)?.context.revision ?? 0);
  f.vault.prepare.mockImplementation(async (context, text) => seal(context, text));
  f.vault.readTextEnvelope.mockImplementation(async (envelope) => texts.get(envelope.nonce)!);

  const enqueue = (value: PendingWrite | undefined) => {
    f.storage.pending.mockResolvedValue(value);
    f.storage.pendingEntry.mockResolvedValue(value && { version: 2, value, seen: false });
  };

  f.storage.enqueue.mockImplementation(async (_id, value) => enqueue(value));

  return { ...f, ledger, expense, layout, units, enqueue };
}

it('reuses verified blocks on unchanged reads and protects them from caller mutation', async () => {
  const f = await personalBlocksFixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const before = f.resource.object()!;
  const [block] = before.layout!.blocks;

  expect(Reflect.set(block.reference, 'revision', 0)).toBe(false);
  expect(Reflect.set(before.layout!.blocks, '0', null)).toBe(false);

  if ('entries' in block) {
    expect(Reflect.set(block.entries[0][1].movement, 'amountMinor', '999')).toBe(false);
  }

  f.vault.readTextEnvelope.mockClear();

  await f.resource.readObject(f.target);

  await f.resource.readObject(f.target);

  expect(f.vault.readTextEnvelope.mock.calls).toEqual([[f.envelope], [f.envelope]]);
  expect(f.resource.object()).toBe(before);
  expect(before.text).toBe(JSON.stringify(f.ledger));
});

it('reconciles the reopened Personal writer before clearing a confirmed outbox entry', async () => {
  const f = await personalBlocksFixture();
  const accepted = { ...pendingBatch(f), writes: [{ envelope: f.envelope, expectedRevision: 0 }] };

  Object.assign(f.initial, { cursor: 1, checkpoint: f.checkpoint });
  f.storage.pending.mockResolvedValue(accepted);
  f.storage.pendingEntry.mockResolvedValue({ version: 2, value: accepted, seen: true });
  f.storage.pendingSeen.mockResolvedValue(true);
  f.storage.acknowledged.mockImplementation(async () => f.enqueue(undefined));

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'verify' });

  expect(f.resource.pending()).toBe(true);

  await f.resource.synchronize(f.target);

  expect(f.resource.synchronized()).toBe(true);
  expect(f.resource.pending()).toBe(false);
  expect(f.resource.conflict()).toBe(false);
  expect(f.resource.verifiedCursor()).toBe(1);

  const after = { ...f.ledger, ownerRfc: 'QQQ010101Q90' };

  await f.resource.savePersonalLedger(f.target, after, 1, vi.fn(), { online: true });

  const saved = f.resource.object()!;

  expect(saved.revision).toBe(2);
  expect(parseLedger(JSON.parse(saved.text!)).ownerRfc).toBe(after.ownerRfc);
  expect(f.storage.acknowledged).toHaveBeenCalledExactlyOnceWith(expect.any(String), accepted.operationId);
  expect(
    f.api.vault.mock.calls.filter(([path]) => path.includes('/sync/')).map(([path]) => path.split('/').at(-1)),
  ).toEqual(['pull']);
});

it('decrypts only the index and changed block on the post-save read', async () => {
  const f = await personalBlocksFixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const after = postMovement(f.ledger, crypto.randomUUID(), f.expense);
  const [changed, unchanged] = f.layout.blocks.map(({ reference }) => reference.objectId);

  const beforeWrite = vi.fn();
  const enqueue = f.storage.enqueue.getMockImplementation()!;

  f.storage.enqueue.mockImplementation(async (...args) => {
    expect(beforeWrite).not.toHaveBeenCalled();
    args[3]?.current?.();

    await enqueue(...args);
  });

  f.vault.readTextEnvelope.mockClear();

  await f.resource.savePersonalLedger(f.target, after, 1, vi.fn(), { online: true, beforeWrite });

  expect(beforeWrite).toHaveBeenCalledOnce();

  expect(f.vault.readTextEnvelope.mock.calls.map(([envelope]) => envelope.context.objectId)).toEqual([
    personalLedgerObjectId,
    changed,
  ]);

  expect(f.resource.object()).toMatchObject({ text: JSON.stringify(after), revision: 2 });
  expect(f.vault.prepare.mock.calls.map(([context]) => context.objectId)).toEqual([changed, personalLedgerObjectId]);
  expect(f.resource.object()?.layout?.blocks.map(({ reference }) => reference.objectId)).toEqual([changed, unchanged]);
});

it('authenticates a different ciphertext with the same reference and nonce', async () => {
  const f = await personalBlocksFixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const objectId = f.layout.blocks[0].reference.objectId;
  const changed = { ...f.units.get(objectId)!, ciphertext: encodeBytes(new Uint8Array(17).fill(1)) };
  const read = f.vault.readTextEnvelope.getMockImplementation()!;

  f.units.set(objectId, changed);
  f.vault.readTextEnvelope.mockImplementation(async (envelope) => {
    if (envelope.ciphertext === changed.ciphertext) {
      throw new VaultError('corrupt');
    }

    return read(envelope);
  });

  await expect(f.resource.readObject(f.target)).rejects.toMatchObject({ code: 'corrupt' });

  expect(f.vault.readTextEnvelope).toHaveBeenLastCalledWith(changed);
  expect(f.resource.object()?.text).toBe(JSON.stringify(f.ledger));
});

it('validates the full index join even when every referenced envelope has been verified', async () => {
  const f = await personalBlocksFixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const [reference] = f.layout.index.blocks;
  const index = { ...f.layout.index, blocks: [reference, reference] };
  const envelope = await f.vault.prepare({ ...f.envelope.context, revision: 2 }, JSON.stringify(index));

  f.units.set(personalLedgerObjectId, envelope);
  f.vault.readTextEnvelope.mockClear();

  await expect(f.resource.readObject(f.target)).rejects.toMatchObject({ code: 'corrupt' });

  expect(f.vault.readTextEnvelope).toHaveBeenCalledExactlyOnceWith(envelope);
  expect(f.resource.object()?.text).toBe(JSON.stringify(f.ledger));
});

it('opens the committed block when it differs from a conflicting outbox block at the same revision', async () => {
  const f = await personalBlocksFixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const after = postMovement(f.ledger, crypto.randomUUID(), f.expense);

  await f.resource.savePersonalLedger(f.target, after, 1, vi.fn(), { online: true });

  const pending = await f.storage.pending('synthetic');
  const [block, index] = syncWriteMembers(pending!);
  const serve = f.api.vault.getMockImplementation()!;

  f.api.vault.mockImplementation(async (path, body) => {
    if (path.endsWith('/sync/push')) {
      return Promise.reject(new HttpErrorResponse({ status: 409, error: { error: 'sync_conflict' } }));
    }

    return serve(path, body);
  });

  // A peer publishes a different version of the same block revision.
  const peerLedger = postMovement(f.ledger, crypto.randomUUID(), { ...f.expense, amountMinor: '200' });
  const peer = splitPersonalLedger(peerLedger, () => crypto.randomUUID(), f.layout);
  const peerBlock = await f.vault.prepare(block.envelope.context, peer.blocks[0].text);
  const peerIndex = await f.vault.prepare(index.envelope.context, JSON.stringify(peer.index));

  f.units.set(block.envelope.context.objectId, peerBlock);
  f.units.set(personalLedgerObjectId, peerIndex);
  f.storage.resolve.mockImplementation(async () => {
    f.enqueue(undefined);

    return undefined;
  });

  await expect(f.resource.synchronize(f.target)).rejects.toMatchObject({ status: 409 });

  expect(f.resource.conflict()).toBe(true);

  f.vault.readTextEnvelope.mockClear();

  await f.resource.useSynchronized(f.target);

  expect(f.vault.readTextEnvelope.mock.calls).toEqual([[peerIndex], [peerBlock]]);
  expect(f.resource.object()).toMatchObject({ text: JSON.stringify(peerLedger), revision: 2 });
  expect(f.resource.conflict()).toBe(false);
});

it('decrypts every block again after locking and reopening the same vault', async () => {
  const f = await personalBlocksFixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  f.resource.lockScope();

  expect(f.resource.object()).toBeNull();

  f.vault.readTextEnvelope.mockClear();

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'local' });

  expect(f.vault.readTextEnvelope.mock.calls).toEqual([...f.units.values()].map((envelope) => [envelope]));
  expect(f.resource.object()?.text).toBe(JSON.stringify(f.ledger));
});

it('reauthenticates unchanged historical blocks after installing a new key generation', async () => {
  const f = await personalBlocksFixture(1);
  const historical = { ...f.binding, key: { ...f.binding.key, generation: 1 } };

  f.vault.localLatestBinding.mockResolvedValue(historical);

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'local' });

  f.vault.readTextEnvelope.mockClear();

  await f.resource.synchronize(f.target, false, true);

  expect(f.vault.advanceGeneration).toHaveBeenCalledExactlyOnceWith(
    historical,
    f.binding,
    expect.any(Uint8Array),
    true,
  );

  expect(f.vault.readTextEnvelope.mock.calls).toEqual([...f.units.values()].map((envelope) => [envelope]));
  expect(f.resource.object()?.text).toBe(JSON.stringify(f.ledger));
});

it('reopens the fresh index when another tab commits a block revision during a read', async () => {
  const f = await fixture(2, 1, true, false, { protocol: 2, objectId: personalLedgerObjectId });
  const accountId = crypto.randomUUID();
  const base = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
  const movementId = crypto.randomUUID();
  const movement = { accountId, kind: 'expense', date: '2026-01-01', amountMinor: '100', note: 'Synthetic' } as const;
  const saved = postMovement(base, movementId, movement);
  const previous = splitPersonalLedger(saved, () => crypto.randomUUID());
  const updated = postMovement(base, movementId, { ...movement, amountMinor: '200' });
  const next = splitPersonalLedger(updated, () => crypto.randomUUID(), previous);
  const changedIndex = { ...f.envelope, context: { ...f.envelope.context, revision: 2 } };
  const [block] = next.blocks;
  const blockEnvelope = {
    ...f.envelope,
    context: { ...f.envelope.context, objectId: block.reference.objectId, revision: 2 },
  };
  let readOldIndex = true;

  f.storage.unit.mockImplementation(async (_id, objectId) => {
    if (objectId === personalLedgerObjectId) {
      const envelope = readOldIndex ? f.envelope : changedIndex;

      readOldIndex = false;

      return envelope;
    }

    return blockEnvelope;
  });

  f.vault.readTextEnvelope.mockImplementation(async (envelope) => {
    if (envelope.context.objectId === blockEnvelope.context.objectId) {
      return block.text;
    }

    return JSON.stringify(envelope === changedIndex ? next.index : previous.index);
  });

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'verify' });

  await f.resource.readObject(f.target);

  expect(f.resource.object()).toMatchObject({ revision: 2, text: JSON.stringify(updated) });
});

it('opens through the normal vault path and authenticates history before cleaning up a committed PIN swap', async () => {
  const f = await fixture(2);
  const oldId = crypto.randomUUID();
  const id = replicaId(f.binding.ownerId, f.binding.key, f.binding.key.scope);
  const digest = await deviceDraftDigest(f.envelope);
  const key = personalVaultDraftKey(id, oldId);

  f.vaultStorage.pinReplacement.mockResolvedValue({
    status: 'committed',
    recipient: f.binding,
    retirements: [],
    draft: { deviceId: oldId, digest },
  });

  f.storage.localDraft.mockImplementation(async (draftKey) => (draftKey === key ? f.envelope : undefined));

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'verify' });

  expect(f.storage.saveLocalDraft).not.toHaveBeenCalled();

  await f.resource.synchronize(f.target, false);

  expect(f.storage.saveLocalDraft).toHaveBeenCalledWith(key, f.envelope, undefined, expect.any(Function), id);
  expect(f.commit.mock.invocationCallOrder[0]).toBeLessThan(f.storage.saveLocalDraft.mock.invocationCallOrder[0]);
});

it('promotes a staged bootstrap pin after a lost reply and reuses it for the opening pull', async () => {
  const f = await fixture(1, 1, true, true);

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'verify' });

  expect(f.storage.bootstrapPin).toHaveBeenCalledOnce();
  expect(f.storage.advanceMembership).toHaveBeenCalledExactlyOnceWith(
    expect.any(String),
    undefined,
    expect.objectContaining({ epoch: 1 }),
  );

  expect(f.commit).not.toHaveBeenCalled();

  await f.resource.synchronize(f.target, false);

  expect(f.api.vault.mock.calls.map(([path]) => path.split('/').at(-1))).toEqual([
    'devices',
    'recovery-deferral',
    'pull',
  ]);

  expect(f.commit).toHaveBeenCalledOnce();
  expect(f.resource.verifiedCursor()).toBe(0);
  expect(f.resource.synchronized()).toBe(true);
  f.api.vault.mockClear();
  f.vault.requirePrimary.mockImplementation(() => {
    throw new VaultError('primary-required');
  });

  const action = f.resource.changeAccess(f.target, { ids: [], checkpoint: '' });

  await expect(action).rejects.toHaveProperty('code', 'primary-required');

  expect(f.api.vault).not.toHaveBeenCalled();
});

it('keeps the retained PIN vault open while retrying signed membership verification', async () => {
  const f = await fixture(1, 1, true);

  vi.useFakeTimers();
  const pin = new TextEncoder().encode('012345');
  const local = { ...f.binding, method: 'pin-argon2id' as const, use: undefined, methodId: 'A'.repeat(43) };

  f.vault.localLatestBinding.mockResolvedValue(local);
  f.api.vault.mockRejectedValueOnce(new HttpErrorResponse({ status: 429 }));

  const opened = f.resource.unlock(f.target, 'synthetic.example.test', false, pin);

  await vi.waitFor(() => expect(f.api.vault).toHaveBeenCalledOnce());

  expect(f.vault.lockContext).not.toHaveBeenCalled();
  expect(f.resource.membership()).toBeNull();
  expect(f.commit).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(60_000);

  await opened;

  expect(f.api.vault).toHaveBeenCalledTimes(3);
  expect(f.resource.membership()).not.toBeNull();
});

it.each([
  { status: 429, delay: 60_000, retryAfter: '60' },
  { status: 503, delay: 1_000, retryAfter: '' },
  { status: 0, delay: 1_000, retryAfter: '' },
])('keeps Household custody open after HTTP $status and verifies on retry', async ({ status, delay, retryAfter }) => {
  const f = await fixture(1, 1, true, false, { use: 'household' });

  vi.useFakeTimers();
  let started!: () => void;
  const requested = new Promise<void>((resolve) => (started = resolve));

  f.api.vault.mockImplementationOnce(async () => {
    started();

    return Promise.reject(new HttpErrorResponse({ status, headers: new HttpHeaders({ 'Retry-After': retryAfter }) }));
  });

  const resumed = f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  await requested;

  await vi.advanceTimersByTimeAsync(delay - 1);

  expect(f.api.vault).toHaveBeenCalledOnce();
  expect(f.resource.ready()).toBe(true);
  expect(f.resource.membership()).toBeNull();
  expect(f.vault.release).not.toHaveBeenCalled();
  expect(f.vault.lockContext).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);

  await resumed;

  await f.resource.synchronize(f.target, false);

  expect(f.api.vault.mock.calls.map(([path]) => path.split('/').at(-1))).toEqual(['devices', 'devices', 'pull']);
  expect(f.resource.object()?.text).toBe('Synthetic object');
  expect(f.resource.synchronized()).toBe(true);
});

it('locks Household custody immediately when the server denies membership access', async () => {
  const f = await fixture(1, 1, true, false, { use: 'household' });

  f.api.vault.mockRejectedValueOnce(new HttpErrorResponse({ status: 403 }));

  await expect(f.resource.resume(f.target, f.binding, 'synthetic.example.test')).rejects.toMatchObject({
    status: 403,
  });

  expect(f.api.vault).toHaveBeenCalledOnce();
  expect(f.vault.lockContext).toHaveBeenCalledWith(f.binding);
  expect(f.resource.object()).toBeNull();
});

describe.each(['personal', 'household'] as const)('a held %s change after a 403', (use) => {
  const denials = [
    { code: 'scope_access_denied', signed: true, roster: true },
    { code: 'device_approval_required', signed: true, roster: false },
    { code: 'csrf_invalid', signed: false, roster: false },
    { code: 'account_verification_required', signed: false, roster: false },
    { code: 'forbidden', signed: false, roster: false },
  ];

  it.each(
    denials.flatMap(({ code, signed, roster }) => [
      { code, endpoint: '/sync/pull', discarded: signed },
      { code, endpoint: '/devices', discarded: roster },
    ]),
  )('handles $code from $endpoint with discard=$discarded', async ({ code, endpoint, discarded }) => {
    const offlinePersonal = use === 'personal';
    const f = await fixture(1, 1, true, false, { use, offlinePersonal, product: niveVaultProduct });

    await f.resource.resume(f.target, f.binding, 'synthetic.example.test', true);

    const pending = pendingBatch(f);

    f.storage.pending.mockResolvedValue(pending);
    f.storage.pendingEntry.mockResolvedValue({ version: 2, value: pending, seen: false });
    f.storage.requiresRebase.mockResolvedValue(true);
    f.database.volatileWrite.mockReturnValue(true);
    f.database.discardReplica.mockImplementation(() => {
      f.storage.pending.mockResolvedValue(undefined);
    });

    const request = f.api.vault.getMockImplementation()!;
    const denial = new HttpErrorResponse({
      status: 403,
      error: { error: code },
      headers: new HttpHeaders({ [vaultProductHeader]: vaultProductProtocol }),
    });

    f.api.vault
      .mockClear()
      .mockImplementation((path, body) => (path.endsWith(endpoint) ? Promise.reject(denial) : request(path, body)));

    const result = f.resource.synchronize(f.target);

    if (offlinePersonal) {
      await expect(result).rejects.toMatchObject({ code: 'recovery-required' });
    } else {
      await expect(result).rejects.toBe(denial);
    }

    const lastRequest = f.api.vault.mock.lastCall;

    expect(lastRequest?.[0].endsWith(endpoint)).toBe(true);
    expect(f.storage.acknowledged).not.toHaveBeenCalled();
    expect(f.database.discardReplica).toHaveBeenCalledTimes(discarded ? 1 : 0);
    expect(f.vault.lockContext).toHaveBeenCalledTimes(offlinePersonal || endpoint === '/devices' || discarded ? 1 : 0);
    expect(f.forgetOfflineEligibility).toHaveBeenCalledTimes(offlinePersonal ? 1 : 0);

    const remaining = await f.storage.pending(replicaId(f.binding.ownerId, f.binding.key, f.binding.key.scope));

    expect(remaining).toBe(discarded ? undefined : pending);
  });
});

describe.each(['roster', 'pull'] as const)('Personal access denied during %s', (stage) => {
  it.each([
    { product: legacyVaultProduct, marked: false, revoked: true },
    { product: legacyVaultProduct, marked: true, revoked: true },
    { product: niveVaultProduct, marked: false, revoked: false },
    { product: niveVaultProduct, marked: true, revoked: true },
  ])('locks $product with marker=$marked and revocation=$revoked', async ({ product, marked, revoked }) => {
    const f = await fixture(1, 1, true, false, { offlinePersonal: true, product, tabStorage: localStorage });
    const denial = new HttpErrorResponse({
      status: 403,
      headers: new HttpHeaders(marked ? { [vaultProductHeader]: vaultProductProtocol } : {}),
    });
    const open = () => f.resource.resume(f.target, f.binding, 'synthetic.example.test');

    try {
      if (stage === 'roster') {
        f.api.vault.mockRejectedValueOnce(denial);

        await expect(open()).rejects.toMatchObject({ code: revoked ? 'recovery-required' : 'unsupported-version' });
      } else {
        await open();

        const reply = f.api.vault.getMockImplementation()!;

        f.api.vault.mockImplementation((path, body) =>
          path.endsWith('/sync/pull') ? Promise.reject(denial) : reply(path, body),
        );

        await expect(f.resource.synchronize(f.target, false)).rejects.toMatchObject({
          code: revoked ? 'recovery-required' : 'unsupported-version',
        });
      }

      expect(f.vault.lockContext).toHaveBeenCalledWith(f.binding);
      expect(f.forgetOfflineEligibility).toHaveBeenCalledTimes(revoked ? 1 : 0);
      expect(f.database.discardReplica).not.toHaveBeenCalled();
      expect(f.resource.membership()).toBeNull();
      expect(f.resource.object()).toBeNull();
      expect(Object.keys(localStorage).some((key) => key.endsWith(`:${f.target.scopeId}`))).toBe(revoked);
    } finally {
      localStorage.clear();
    }
  });
});

it('restores the retained PIN vault locally and verifies membership on the first authorized sync', async () => {
  const f = await fixture(1, 1, true);
  const pin = new TextEncoder().encode('012345');
  const local = { ...f.binding, method: 'pin-argon2id' as const, use: undefined, methodId: 'A'.repeat(43) };

  f.vault.localLatestBinding.mockResolvedValue(local);

  await f.resource.unlock(f.target, '', false, pin, { mode: 'local' });

  expect(f.api.vault).not.toHaveBeenCalled();
  expect(f.vault.lockContext).not.toHaveBeenCalled();
  expect(f.resource.membership()).toBeNull();

  await f.resource.synchronize(f.target, false);

  expect(f.api.vault.mock.calls.map(([path]) => path.split('/').at(-1))).toEqual([
    'devices',
    'recovery-deferral',
    'pull',
  ]);

  expect(f.resource.synchronized()).toBe(true);
});

it('retries a throttled restore page and commits the complete pull without restarting', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });

  const f = await fixture(1, 1, true);
  const request = f.api.vault.getMockImplementation()!;
  const secondEnvelope = dataEnvelopeSchema.parse({
    ...f.envelope,
    context: { ...f.envelope.context, revision: 2, previousCheckpoint: f.checkpoint },
  });
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(syncCheckpointMessage(2, f.checkpoint, secondEnvelope)),
  );
  const head = { cursor: 2, checkpoint: encodeBytes(new Uint8Array(digest)) };
  const cursors: number[] = [];
  let throttled!: () => void;
  const rateLimited = new Promise<void>((resolve) => (throttled = resolve));

  f.api.vault.mockImplementation(async (path, body?: { head: { cursor: number } }) => {
    const reply = await request(path);

    if (!('events' in reply) || !reply.events) {
      return reply;
    }

    const cursor = body!.head.cursor;

    cursors.push(cursor);

    if (cursors.length === 2) {
      throttled();

      return Promise.reject(new HttpErrorResponse({ status: 429, headers: new HttpHeaders({ 'Retry-After': '2' }) }));
    }

    return {
      ...reply,
      head,
      more: cursor === 0,
      events: cursor === 0 ? reply.events : [{ ...head, previousCheckpoint: f.checkpoint, envelope: secondEnvelope }],
    };
  });

  const restore = f.resource.unlock(f.target, 'synthetic.example.test', false);

  await rateLimited;

  await vi.advanceTimersByTimeAsync(1_999);

  expect(cursors).toEqual([0, 1]);
  expect(f.commit).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);

  await restore;

  expect(cursors).toEqual([0, 1, 1]);
  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/devices'))).toHaveLength(1);
  expect(f.commit).toHaveBeenCalledOnce();
  expect(f.commit).toHaveBeenCalledWith(expect.any(String), f.initial, expect.objectContaining(head), [
    expect.objectContaining({ envelope: f.envelope }),
    expect.objectContaining({ envelope: secondEnvelope }),
  ]);
});

it('authenticates and displays an authorized historical generation while retaining the current writing binding', async () => {
  const f = await fixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  expect(f.vault.connect).toHaveBeenCalledWith(f.binding, 'synthetic.example.test', false, {
    unlock: undefined,
    initialKey: undefined,
  });

  expect(f.vault.readEnvelope).toHaveBeenCalledWith(f.envelope, false);
  expect(f.vault.readTextEnvelope).toHaveBeenCalledWith(f.envelope);
  expect(f.commit).toHaveBeenCalledWith(
    expect.any(String),
    f.initial,
    { cursor: 1, checkpoint: f.checkpoint, generation: 2, epoch: 4 },
    [expect.objectContaining({ envelope: f.envelope })],
  );

  expect(f.resource.synchronized()).toBe(true);
});

it.each([
  { generation: 3, schema: 1, code: 'corrupt' },
  { generation: 1, schema: 2, code: 'unsupported-version' },
])(
  'preserves explicit rejection of an unavailable generation or schema: $code',
  async ({ generation, schema, code }) => {
    const f = await fixture(generation, schema);

    await expect(f.resource.unlock(f.target, 'synthetic.example.test', false)).rejects.toMatchObject({ code });

    expect(f.vault.readEnvelope).not.toHaveBeenCalled();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.resource.synchronized()).toBe(false);
  },
);

it('rejects a late binding lookup before it can reconnect an obsolete vault', async () => {
  const f = await fixture();
  let resolve!: (value: WrappingContext) => void;

  f.vault.localLatestBinding.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const old = f.resource.unlock(f.target, 'synthetic.example.test', false);
  const rejected = expect(old).rejects.toMatchObject({ code: 'stale-operation' });

  await vi.waitFor(() => expect(f.vault.localLatestBinding).toHaveBeenCalledTimes(1));

  f.resource.recovery.pin.set('048');
  f.resource.close();
  resolve(f.binding);

  await rejected;

  expect(f.resource.recovery.pin()).toBe('');
  expect(f.vault.connect).not.toHaveBeenCalled();
  expect(f.commit).not.toHaveBeenCalled();
});

it('rejects every operation for an object other than the explicitly unlocked target', async () => {
  const f = await fixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const target = { ...f.target, objectId: '66666666-6666-4666-8666-666666666666' };
  const calls = f.api.vault.mock.calls.length;

  for (const action of [
    () => f.resource.save(target, 'Wrong object'),
    () => f.resource.synchronize(target),
    () => f.resource.readObject(target),
    () => f.resource.useSynchronized(target),
  ]) {
    await expect(action()).rejects.toMatchObject({ code: 'stale-operation' });
  }

  expect(f.api.vault.mock.calls).toHaveLength(calls);
});

it('does not resume an old save after another object is unlocked in the same scope', async () => {
  const f = await fixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  let resolve!: (value: undefined) => void;

  f.storage.pendingEntry.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const old = f.resource.save(f.target, 'Old private draft');

  f.resource.close();

  let reads: number;

  try {
    await f.resource.unlock(
      { ...f.target, objectId: '66666666-6666-4666-8666-666666666666' },
      'synthetic.example.test',
      false,
    );

    reads = f.vault.readEnvelope.mock.calls.length;
  } finally {
    resolve(undefined);

    await expect(old).rejects.toMatchObject({ code: 'stale-operation' });
  }

  expect(f.vault.readEnvelope.mock.calls).toHaveLength(reads);
  expect(f.resource.pending()).toBe(false);
  expect(f.resource.synchronized()).toBe(true);
});

it.each([{ draft: false, seen: false }, { seen: false }, { draft: true, seen: true }])(
  'blocks an outbox entry that cannot be edited (%j)',
  async (state) => {
    const f = await fixture();

    await f.resource.unlock(f.target, 'synthetic.example.test', false);

    const operationId = crypto.randomUUID();

    f.storage.pendingEntry.mockResolvedValue({
      version: 2,
      ...state,
      value: {
        protocol: 2,
        operationId,
        writes: [{ expectedRevision: 0, envelope: f.envelope }],
        head: { cursor: 0, checkpoint: null },
        authorization: {
          key: f.envelope.context.key,
          deviceId: f.binding.deviceId,
          epoch: 1,
          operationId,
          target: f.binding.key.scope,
          action: 'sync',
          bodyHash: encodeBytes(new Uint8Array(32)),
          signature: encodeBytes(new Uint8Array(64)),
        },
      },
    });

    await f.resource.readObject(f.target);

    expect(f.resource.object()?.draft).toBeUndefined();

    await expect(f.resource.save(f.target, 'Later edit', 1, undefined, { editDraft: true })).rejects.toBeInstanceOf(
      PendingUploadError,
    );
  },
);

it('reports a revision conflict when the synchronized object revision moved', async () => {
  const f = await fixture();

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  await f.resource.synchronize(f.target);

  const pin = (
    f.storage.commit.mock.lastCall as unknown as [unknown, unknown, Awaited<ReturnType<typeof f.storage.pin>>]
  )[2];

  f.storage.pin.mockResolvedValue(pin);

  await expect(f.resource.save(f.target, 'Stale edit', 0)).rejects.toMatchObject({ code: 'revision-conflict' });
});

function pendingBatch(f: Awaited<ReturnType<typeof fixture>>): SyncBatch {
  const operationId = createOperationId(crypto);
  const key = f.envelope.context.key;

  return {
    protocol: 2,
    operationId,
    head: { cursor: 0, checkpoint: null },
    writes: Array.from({ length: 2 }, () => ({
      expectedRevision: 1,
      envelope: { ...f.envelope, context: { ...f.envelope.context, objectId: crypto.randomUUID(), revision: 2 } },
    })),
    authorization: {
      key,
      target: key.scope,
      deviceId: f.binding.deviceId,
      operationId,
      epoch: 1,
      action: 'sync',
      bodyHash: encodeBytes(new Uint8Array(32)),
      signature: encodeBytes(new Uint8Array(64)),
    },
  };
}

function stagedImportDraft(envelope: DataEnvelope) {
  const accountId = crypto.randomUUID();
  const base = addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
  const imported = {
    ...base,
    movements: Array.from({ length: 80 }, (_, i) => ({
      id: crypto.randomUUID(),
      movement: {
        kind: 'expense' as const,
        accountId,
        date: `${1900 + i}-01-01`,
        amountMinor: '100',
        note: 'Synthetic import',
      },
    })),
  };
  const draft = { id: crypto.randomUUID(), envelope, baseRevision: 1, text: JSON.stringify(imported) };

  return { base, imported, accountId, draft };
}

it.each([false, true])('discards a quota-rejected draft with concurrent outbox write: %s', async (concurrent) => {
  const f = await fixture(2, 1, true, false, {
    protocol: 2,
    objectId: personalLedgerObjectId,
    offlinePersonal: true,
    budgetRotation: true,
  });
  const { base, draft } = stagedImportDraft(f.envelope);
  const readDraft = vi.spyOn(PersonalVaultDraft.prototype, 'read').mockResolvedValue(undefined);
  const discard = vi.spyOn(PersonalVaultDraft.prototype, 'discard').mockResolvedValue();

  f.vault.readTextEnvelope.mockResolvedValue(
    JSON.stringify(splitPersonalLedger(base, () => crypto.randomUUID()).index),
  );

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  readDraft.mockResolvedValue(draft);

  await f.resource.readObject(f.target);

  const serve = f.api.vault.getMockImplementation()!;

  f.api.vault.mockImplementation(async (path, body) => {
    if (body && 'capacity' in body) {
      return Promise.reject(new HttpErrorResponse({ status: 413, error: { error: 'quota_exceeded' } }));
    }

    return serve(path, body);
  });

  await expect(f.resource.synchronize(f.target)).rejects.toThrow('ledger_quota_exceeded');

  expect(f.resource.pending()).toBe(true);
  expect(f.resource.syncQuotaRejected()).toBe(true);

  const otherWrite = pendingBatch(f);

  f.api.vault.mockImplementation(async (path, body) => {
    if (concurrent && path.endsWith('/sync/pull')) {
      f.storage.pending.mockResolvedValue(otherWrite);
    }

    return serve(path, body);
  });

  await f.resource.useSynchronized(f.target);

  expect(discard).toHaveBeenCalledWith(draft);
  expect(f.storage.resolve).not.toHaveBeenCalled();
  expect(f.resource.object()).toMatchObject({ text: JSON.stringify(base), revision: 1 });
  expect(f.resource.pending()).toBe(concurrent);
  expect(f.resource.synchronized()).toBe(!concurrent);
  expect(f.resource.conflict()).toBe(false);
});

it.each(['matching', 'newer', 'unassociated'] as const)(
  'discards a quota-rejected staged write after reopening with a %s draft',
  async (association) => {
    const f = await fixture(2, 1, true, false, {
      protocol: 2,
      objectId: personalLedgerObjectId,
      offlinePersonal: true,
      budgetRotation: true,
    });
    const { base, imported, accountId, draft } = stagedImportDraft(f.envelope);
    const latest =
      association === 'newer'
        ? {
            ...draft,
            id: crypto.randomUUID(),
            text: JSON.stringify(renameAccount(imported, accountId, 'Renamed synthetic account')),
          }
        : draft;
    const readDraft = vi.spyOn(PersonalVaultDraft.prototype, 'read').mockResolvedValue(undefined);
    const discard = vi.spyOn(PersonalVaultDraft.prototype, 'discard').mockResolvedValue();
    const texts = new Map([
      [f.target.objectId, JSON.stringify(splitPersonalLedger(base, () => crypto.randomUUID()).index)],
    ]);
    let stagedDraftId: string | undefined;

    f.vault.prepare.mockImplementation(async (context, text) => {
      texts.set(context.objectId, text);

      return { ...f.envelope, context };
    });

    f.vault.readTextEnvelope.mockImplementation(async (envelope) => texts.get(envelope.context.objectId)!);
    f.storage.revision.mockImplementation(async (_id, objectId) => Number(objectId === f.target.objectId));
    f.storage.enqueue.mockImplementation(async (_id, value, _pin, options) => {
      f.storage.pending.mockResolvedValue(value);
      f.storage.pendingEntry.mockResolvedValue({ version: 2, value, seen: false });
      stagedDraftId = options?.localDraftId;
      readDraft.mockResolvedValue(latest);
    });

    f.storage.resolve.mockImplementation(async (_id, _operationId, _replacement, _automatic, candidate) => {
      if (candidate && stagedDraftId === candidate.id) {
        readDraft.mockResolvedValue(undefined);
      }

      f.storage.pending.mockResolvedValue(undefined);
      f.storage.pendingEntry.mockResolvedValue(undefined);

      return stagedDraftId !== undefined;
    });

    await f.resource.unlock(f.target, 'synthetic.example.test', false);

    readDraft.mockResolvedValue(draft);

    await f.resource.readObject(f.target);

    const serve = f.api.vault.getMockImplementation()!;
    const quota = new HttpErrorResponse({ status: 413, error: { error: 'quota_exceeded' } });

    f.api.vault.mockImplementation(async (path, body) => {
      if (path.endsWith('/sync/push')) {
        return Promise.reject(quota);
      }

      return serve(path, body);
    });

    await expect(f.resource.synchronize(f.target)).rejects.toMatchObject({ status: 413 });

    const entry = await f.storage.pendingEntry('synthetic');
    const pending = entry?.value;

    expect(pending?.protocol).toBe(2);
    expect(stagedDraftId).toBe(draft.id);

    if (association === 'unassociated') {
      stagedDraftId = undefined;
    }

    await f.resource.unlock(f.target, 'synthetic.example.test', false);

    await expect(f.resource.synchronize(f.target)).rejects.toMatchObject({ status: 413 });

    expect(f.resource.syncQuotaRejected()).toBe(true);

    await f.resource.useSynchronized(f.target);

    expect(f.storage.resolve).toHaveBeenCalledExactlyOnceWith(expect.any(String), pending?.operationId, null, false, {
      id: latest.id,
      key: expect.any(String),
      envelope: latest.envelope,
      current: expect.any(Function),
    });

    const retained = association !== 'matching';

    expect(f.resource.object()).toMatchObject(
      retained ? { text: latest.text, draft: latest.id, revision: 2 } : { text: JSON.stringify(base), revision: 1 },
    );

    expect(f.resource.pending()).toBe(retained);
    expect(f.resource.conflict()).toBe(association === 'unassociated');

    if (association !== 'unassociated') {
      return;
    }

    expect(f.resource.syncQuotaRejected()).toBe(true);

    await f.resource.useSynchronized(f.target);

    expect(discard).toHaveBeenCalledExactlyOnceWith(latest);
    expect(f.storage.resolve).toHaveBeenCalledTimes(1);
    expect(f.resource.object()).toMatchObject({ text: JSON.stringify(base), revision: 1 });
    expect(f.resource.pending()).toBe(false);
    expect(f.resource.conflict()).toBe(false);
  },
);

it.each([
  { status: 409, serverCode: 'sync_conflict', expectedError: { status: 409 } },
  { status: 400, serverCode: 'request_invalid', expectedError: { code: 'unsupported-version' } },
  { status: 400, serverCode: 'device_proof_invalid', expectedError: { status: 400 } },
  { status: 413, serverCode: 'quota_exceeded', expectedError: { status: 413 } },
  { status: 409, serverCode: 'nonce_budget_exhausted', expectedError: { code: 'primary-required' } },
])(
  'discards a batch rejected with $serverCode when the open object is outside the batch',
  async ({ status, serverCode, expectedError }) => {
    const f = await fixture(2);

    await f.resource.unlock(f.target, 'synthetic.example.test', false);

    const pending = pendingBatch(f);
    const serve = f.api.vault.getMockImplementation()!;

    f.storage.pending.mockResolvedValue(pending);
    f.storage.pendingEntry.mockResolvedValue({ version: 2, seen: false, value: pending });
    f.vault.requirePrimary.mockImplementation(() => {
      throw new VaultError('primary-required');
    });

    f.api.vault.mockImplementation(async (path, body) => {
      if (path.endsWith('/sync/push')) {
        return Promise.reject(new HttpErrorResponse({ status, error: { error: serverCode } }));
      }

      return serve(path, body);
    });

    await expect(f.resource.synchronize(f.target)).rejects.toMatchObject(expectedError);

    expect(f.resource.conflict()).toBe(true);
    expect(f.resource.batchOutcomeUnknown()).toBe(true);
    expect(f.api.vault).toHaveBeenCalledWith(
      expect.stringMatching(/\/sync\/push$/),
      expect.objectContaining({ protocol: 2 }),
      expect.any(AbortSignal),
      'POST',
      45_000,
    );

    await f.resource.useSynchronized(f.target);

    expect(f.storage.resolve).toHaveBeenCalledExactlyOnceWith(expect.any(String), pending.operationId, null, false);
    expect(f.resource.object()).toMatchObject({ text: 'Synthetic object', revision: 1 });
    expect(f.resource.conflict()).toBe(false);
    expect(f.resource.pending()).toBe(false);
  },
);

it('keeps a one-object write queued after an invalid receipt without creating a conflict', async () => {
  const f = await fixture(2);

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const batch = pendingBatch(f);
  const pending = { ...batch, writes: batch.writes.slice(0, 1) };
  const serve = f.api.vault.getMockImplementation()!;

  f.storage.pending.mockResolvedValue(pending);
  f.storage.pendingEntry.mockResolvedValue({ version: 2, seen: false, value: pending });
  f.api.vault.mockImplementation(async (path, body) => {
    if (path.endsWith('/sync/push')) {
      const receipt = await serve(path, body);

      return { ...receipt, protocol: 1 };
    }

    return serve(path, body);
  });

  await expect(f.resource.synchronize(f.target)).rejects.toMatchObject({ code: 'unavailable' });

  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/sync/push'))).toHaveLength(1);
  expect(f.storage.acknowledged).not.toHaveBeenCalled();
  expect(f.resource.pending()).toBe(true);
  expect(f.resource.synchronized()).toBe(false);
  expect(f.resource.conflict()).toBe(false);
});

it.each(['retry', 'discard'] as const)(
  'acknowledges a published batch after a protocol rejection on %s',
  async (action) => {
    const f = await fixture(2);

    await f.resource.unlock(f.target, 'synthetic.example.test', false);

    const pending = pendingBatch(f);
    const serve = f.api.vault.getMockImplementation()!;
    let seen = false;

    f.storage.pending.mockResolvedValue(pending);
    f.storage.pendingEntry.mockResolvedValue({ version: 2, seen: false, value: pending });
    f.storage.pendingSeen.mockImplementation(async () => seen);
    f.api.vault.mockImplementation(async (path, body) => {
      if (path.endsWith('/sync/push')) {
        seen = action === 'retry';

        return Promise.reject(new HttpErrorResponse({ status: 400, error: { error: 'request_invalid' } }));
      }

      return serve(path, body);
    });

    if (action === 'retry') {
      await f.resource.synchronize(f.target);
    } else {
      await expect(f.resource.synchronize(f.target)).rejects.toMatchObject({ code: 'unsupported-version' });

      expect(f.resource.batchOutcomeUnknown()).toBe(true);

      seen = true;

      await f.resource.useSynchronized(f.target);
    }

    expect(f.storage.acknowledged).toHaveBeenCalledExactlyOnceWith(expect.any(String), pending.operationId);
    expect(f.storage.resolve).not.toHaveBeenCalled();
    expect(f.resource.conflict()).toBe(false);
    expect(f.resource.pending()).toBe(false);
  },
);

it('replaces all pending batch members after a nonce-budget rotation', async () => {
  const f = await fixture(1, 1, false, false, { budgetRotation: true, protocol: 2 });

  await f.resource.unlock(f.target, 'synthetic.example.test', false);

  const pending = pendingBatch(f);

  f.storage.pending.mockResolvedValue(pending);
  f.vault.readTextEnvelope.mockClear();

  await f.resource.synchronize(f.target);

  const [, operationId, replacement, automatic] = f.storage.resolve.mock.lastCall!;

  expect(operationId).toBe(pending.operationId);
  expect(automatic).toBe(true);
  expect(replacement?.protocol).toBe(2);
  expect(replacement?.operationId).not.toBe(pending.operationId);
  expect(f.vault.readTextEnvelope).toHaveBeenNthCalledWith(1, pending.writes[0].envelope);
  expect(f.vault.readTextEnvelope).toHaveBeenNthCalledWith(2, pending.writes[1].envelope);
  expect(replacement).toMatchObject({
    protocol: 2,
    authorization: { epoch: 2 },
    writes: pending.writes.map(({ envelope, expectedRevision }) => ({
      expectedRevision,
      envelope: { context: { objectId: envelope.context.objectId, key: { generation: 2 }, revision: 2 } },
    })),
  });
});

it('restores an already opened local scope for its new view with a membership refresh before synchronization', async () => {
  const f = await fixture();

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  expect(f.api.vault.mock.calls).toEqual([[expect.stringMatching(/\/devices$/), undefined, expect.any(AbortSignal)]]);
  expect(f.vault.canResume).toHaveBeenCalledWith(f.binding);
  expect(f.vault.resume).toHaveBeenCalledWith(f.binding);
  expect(f.vault.connect).not.toHaveBeenCalled();

  expect(f.vault.readTextEnvelope).toHaveBeenCalledWith(f.envelope);
  f.resource.close();
  expect(f.vault.lock).not.toHaveBeenCalled();
  expect(f.storage.close).toHaveBeenCalled();
});

it('reuses a freshly verified Personal membership on warm resume and refreshes it after expiry', async () => {
  const f = await fixture(1, 1, true, false, { offlinePersonal: true });
  const time = vi.spyOn(Date, 'now');
  const checkedAt = Date.now();

  time.mockReturnValue(checkedAt);

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  time.mockReturnValue(checkedAt + 1_000);

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/devices'))).toHaveLength(1);
  expect(f.resource.membership()?.registry.epoch).toBe(4);

  time.mockReturnValue(checkedAt + 10_000);

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/devices'))).toHaveLength(2);
});

it('refreshes a warm Personal membership after device approval in that vault', async () => {
  const f = await fixture(1, 1, true, false, { offlinePersonal: true });
  const session = TestBed.inject(Session).cancellation();

  vi.spyOn(Date, 'now').mockReturnValue(Date.now());

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  forgetPersonalMembership(session, { ...f.binding, key: { ...f.binding.key, domain: 'other' } });

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/devices'))).toHaveLength(1);

  forgetPersonalMembership(session, f.binding);

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  expect(f.api.vault.mock.calls.filter(([path]) => path.endsWith('/devices'))).toHaveLength(2);
});

it('rejects a late navigation resume before it can replace the target or reconnect custody', async () => {
  const f = await fixture();
  let finish!: (value: WrappingContext) => void;

  f.vault.localLatestBinding.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = f.resource.resume(f.target, f.binding, 'synthetic.example.test');
  const rejected = expect(pending).rejects.toMatchObject({ code: 'stale-operation' });

  f.resource.close();
  finish(f.binding);

  await rejected;

  expect(f.vault.connect).not.toHaveBeenCalled();
  expect(f.api.vault).not.toHaveBeenCalled();
});

it('retains the authorized roster epoch and generation through navigation before the first sync page arrives', async () => {
  const f = await fixture();
  const request = f.api.vault.getMockImplementation()!;
  let finish!: (page: Awaited<ReturnType<typeof request>>) => void;
  const delayed = new Promise<Awaited<ReturnType<typeof request>>>((resolve) => {
    finish = resolve;
  });

  f.api.vault.mockImplementation((path) => (path.endsWith('/sync/pull') ? delayed : request(path)));
  const opening = f.resource.unlock(f.target, 'synthetic.example.test', false);
  const canceled = expect(opening).rejects.toMatchObject({ code: 'stale-operation' });

  await vi.waitFor(() => expect(f.api.vault.mock.calls.some(([path]) => path.endsWith('/sync/pull'))).toBe(true));

  expect(f.initial.epoch).toBe(4);
  expect(f.commit).not.toHaveBeenCalled();
  f.resource.close();

  await f.resource.resume(f.target, f.binding, 'synthetic.example.test');

  f.api.vault.mockImplementation(async (path) => {
    const page = await request(path);

    return 'events' in page && page.events ? { ...page, epoch: 2 } : page;
  });

  await expect(f.resource.synchronize(f.target)).rejects.toMatchObject({ code: 'context-mismatch' });

  expect(f.commit).not.toHaveBeenCalled();
  expect(f.initial).toEqual({ cursor: 0, checkpoint: null, generation: 2, epoch: 4 });

  const page = await request('/sync/pull');

  finish(page);

  await canceled;
});

it('rejects unsigned removal of the local device without committing new sync state', async () => {
  const f = await fixture();
  const read = f.api.vault.getMockImplementation()!;

  f.api.vault.mockImplementationOnce(async (path) => {
    const registry = await read(path);

    return { ...registry, devices: [] };
  });

  await expect(f.resource.unlock(f.target, 'synthetic.example.test', false)).rejects.toMatchObject({ code: 'corrupt' });

  expect(f.commit).not.toHaveBeenCalled();
});

it('pushes and pulls ordinary changes while exact consent for a late recovery draft is pending', async () => {
  const f = await fixture(2, 1, false, false, { protocol: 2 });
  const id = replicaId(f.binding.ownerId, f.binding.key, f.binding.key.scope);
  const key = personalVaultDraftKey(id, f.retiredDevice);
  const queued = pendingBatch(f);

  f.vaultStorage.pinReplacement.mockResolvedValue({
    status: 'committed',
    recipient: f.binding,
    retirements: [{ deviceId: f.retiredDevice }],
    draft: { deviceId: f.retiredDevice },
  });

  f.storage.localDraft.mockImplementation(async (candidate) => (candidate === key ? f.envelope : undefined));
  f.storage.saveLocalDraft.mockImplementation(async () => {
    f.storage.localDraft.mockResolvedValue(undefined);
  });

  f.storage.pending.mockResolvedValue(queued);
  f.storage.pendingEntry.mockResolvedValue({ version: 2, value: queued, seen: false });
  f.storage.acknowledged.mockImplementation(async () => {
    f.storage.pending.mockResolvedValue(undefined);
    f.storage.pendingEntry.mockResolvedValue(undefined);
  });

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'verify' });

  await f.resource.synchronize(f.target);

  const paths = f.api.vault.mock.calls.map(([path]) => path);

  expect(paths).toContainEqual(expect.stringMatching(/\/sync\/push$/));
  expect(paths).toContainEqual(expect.stringMatching(/\/sync\/pull$/));
  expect(f.storage.acknowledged).toHaveBeenCalledWith(id, queued.operationId);
  expect(f.storage.saveLocalDraft).not.toHaveBeenCalled();
  expect(f.vaultStorage.advancePinRetirements).not.toHaveBeenCalled();

  const state = f.resource.pinRetirement();

  if (state?.reason !== 'draft-consent-required') {
    throw new Error('Expected a late draft to require consent');
  }

  await f.resource.synchronize(f.target, true, false, state.consent);

  expect(f.storage.saveLocalDraft).toHaveBeenCalledWith(key, f.envelope, undefined, expect.any(Function), id);
  expect(f.vaultStorage.advancePinRetirements).toHaveBeenCalledOnce();
  expect(f.resource.pinRetirement()).toBeNull();
  expect(f.resource.synchronized()).toBe(true);
});

it.each([
  [1, 'retry'],
  [1, 'discard'],
  [2, 'retry'],
  [2, 'discard'],
] as const)('reviews a %s-object pending write after signed rotation and can %s it', async (count, action) => {
  const f = await fixture(2, 1, false, false);
  const batch = pendingBatch(f);
  const key = { ...batch.authorization.key, generation: 1 };
  const authorization = { ...batch.authorization, key, deviceId: f.retiredDevice };
  const writes = batch.writes.map(({ envelope, expectedRevision }) => ({
    envelope: { ...envelope, context: { ...envelope.context, key } },
    expectedRevision,
  }));
  const { operationId } = batch;
  const pending: PendingWrite = { ...batch, writes: writes.slice(0, count), authorization };

  f.vaultStorage.pinReplacement.mockResolvedValue({
    status: 'committed',
    recipient: f.binding,
    pendingAccounted: true,
    retirements: [{ deviceId: f.retiredDevice }],
  });

  f.storage.pending.mockResolvedValue(pending);
  f.storage.pendingEntry.mockResolvedValue({ version: 2, value: pending, seen: false, needsRebase: true });
  f.vault.readTextEnvelope.mockImplementation(async (envelope) =>
    envelope.context.key.generation === 1 ? 'Retained synthetic edit' : 'Synced synthetic object',
  );

  await f.resource.unlock(f.target, 'synthetic.example.test', false, undefined, { mode: 'verify' });

  await f.resource.synchronize(f.target);

  expect(f.resource.membership()?.verified.head.key.generation).toBe(2);
  expect(f.resource.membership()?.verified.head.members.has(f.retiredDevice)).toBe(false);
  expect(f.vaultStorage.advancePinRetirements).toHaveBeenCalledOnce();
  expect(f.resource.conflict()).toBe(true);
  expect(f.resource.batchOutcomeUnknown()).toBe(true);

  await expect(f.resource.reviewPinRecoveryWrite(f.target)).resolves.toMatchObject({
    operationId,
    outcomeUnknown: true,
    edits: syncWriteMembers(pending).map(({ envelope, expectedRevision }) => ({
      objectId: envelope.context.objectId,
      expectedRevision,
      text: 'Retained synthetic edit',
    })),
  });

  expect(f.storage.resolve).not.toHaveBeenCalled();
  expect(f.storage.acknowledged).not.toHaveBeenCalled();

  const clear = async () => {
    f.storage.pending.mockResolvedValue(undefined);
    f.storage.pendingEntry.mockResolvedValue(undefined);
  };

  if (action === 'discard') {
    f.storage.resolve.mockImplementation(clear);

    await f.resource.useSynchronized(f.target);

    expect(f.storage.resolve).toHaveBeenCalledExactlyOnceWith(expect.any(String), operationId, null, false);
  } else {
    f.vaultStorage.pinReplacement.mockResolvedValue({ status: 'committed', recipient: f.binding, retirements: [] });
    f.commit.mockImplementationOnce(async () => {
      f.storage.pendingEntry.mockResolvedValue({ version: 2, value: pending, seen: true });
    });

    f.storage.acknowledged.mockImplementation(clear);

    await f.resource.synchronize(f.target);

    expect(f.storage.acknowledged).toHaveBeenCalledExactlyOnceWith(expect.any(String), operationId);
    expect(f.storage.resolve).not.toHaveBeenCalled();
  }

  expect(f.api.vault.mock.calls.some(([path]) => path.endsWith('/sync/push'))).toBe(false);
  expect(f.resource.object()?.text).toBe('Synced synthetic object');
  expect(f.resource.conflict()).toBe(false);
  expect(f.resource.pending()).toBe(false);
});
