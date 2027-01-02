import { HttpErrorResponse } from '@angular/common/http';
import {
  createOperationId,
  syncWriteMembers,
  VaultError,
  type DataEnvelope,
  type MembershipMember,
  type MembershipRecord,
} from '@visomi-stack/shared-db';
import {
  encodeBytes,
  SyncReplica,
  webCryptoDigest,
  type PendingWrite,
  type ReplicaStorage,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage, IndexedDbVaultStorage } from '@visomi-stack/web-frontend-db/storage';

import type { AccessDecision, CheckedMembership } from './example-membership';
import { deviceDraftDigest } from './personal-vault-draft';
import { binding } from './vault-pin-recovery.fixture';
import { resumePinRetirement, type RetirementDraftConsent } from './vault-pin-retirement';
import { synchronizeVaultReplica } from './vault-transport';

type Options = Parameters<typeof resumePinRetirement>[0];
type Receipt = Awaited<ReturnType<IndexedDbVaultStorage['advancePinRetirements']>>;

const next = { ...binding, deviceId: crypto.randomUUID() };
const possiblyApproved = crypto.randomUUID();
const neverApproved = crypto.randomUUID();
const uncertain = crypto.randomUUID();
const backup = crypto.randomUUID();
const otherBrowser = crypto.randomUUID();
const checkpoint = encodeBytes(new Uint8Array(32));
const signature = encodeBytes(new Uint8Array(64));
const history = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

function pending(count: 1 | 2 = 1): PendingWrite {
  const key = { ...binding.key, generation: 1 };
  const operationId = createOperationId(crypto);
  const write = () => ({
    expectedRevision: 0,
    envelope: {
      format: 'visomi.data',
      version: 2,
      algorithm: 'A256GCM',
      nonce: encodeBytes(new Uint8Array(12)),
      ciphertext: encodeBytes(new Uint8Array(17)),
      context: {
        key,
        target: key.scope,
        objectId: crypto.randomUUID(),
        schemaVersion: 1,
        revision: 1,
        kind: 'record',
        previousCheckpoint: null,
      },
    } satisfies DataEnvelope,
  });
  const authorization = {
    key,
    target: key.scope,
    deviceId: binding.deviceId,
    operationId,
    epoch: 2,
    action: 'sync' as const,
    bodyHash: checkpoint,
    signature,
  };
  const head = { cursor: 0, checkpoint: null };

  return { protocol: 2, operationId, authorization, head, writes: Array.from({ length: count }, write) };
}

function environment(count: 1 | 2 = 1) {
  const value = pending(count);
  let entry: Awaited<ReturnType<IndexedDbReplicaStorage['pendingEntry']>> = { version: 2, value, seen: false };
  let draft: DataEnvelope | undefined;
  let receipt: Receipt = {
    status: 'committed',
    recipient: next,
    draft: { deviceId: binding.deviceId },
    retirements: [
      { deviceId: binding.deviceId },
      { deviceId: possiblyApproved, approvalEpoch: 3 },
      { deviceId: neverApproved, approvalEpoch: 3 },
      { deviceId: uncertain, approvalEpoch: 8 },
    ],
  };
  const member = (deviceId: string, memberKind: MembershipMember['memberKind'] = 'device'): MembershipMember => ({
    memberKind,
    challenge: {
      format: 'visomi.device-enrollment',
      version: 1,
      key: binding.key,
      ownerId: binding.ownerId,
      deviceId,
      requestId: crypto.randomUUID(),
      expiresAt: '2026-12-01T00:00:00.000Z',
      keys: { signing: 'AQ', encryption: 'Ag' },
      challenge: checkpoint,
    },
  });
  const members = new Map(
    [binding.deviceId, next.deviceId, possiblyApproved, backup, otherBrowser].map(
      (id) => [id, member(id, id === backup ? 'recovery' : 'device')] as const,
    ),
  );
  const enrolled = new Set(members.keys());
  const pin = { cursor: 0, checkpoint: null as string | null, epoch: 4, generation: 2 };
  const membership: CheckedMembership = {
    registry: {
      phase: 'ready',
      key: binding.key,
      epoch: 4,
      history: [1],
      devices: [],
      membership: { ownerId: binding.ownerId, records: [] },
    },
    verified: {
      records: [],
      head: {
        key: binding.key,
        ownerId: binding.ownerId,
        pin: { epoch: 4, checkpoint },
        members,
        previouslyEnrolled: enrolled,
        rotating: false,
      },
    },
  };
  const pinReplacement = vi.fn(async () => receipt);
  const advancePinRetirements = vi.fn<IndexedDbVaultStorage['advancePinRetirements']>(
    async ({ expected, finished }) => {
      expect(expected).toBe(receipt);
      receipt = {
        ...receipt,
        pendingAccounted: true,
        retirements: receipt.retirements.filter(({ deviceId }) => !finished.has(deviceId)),
      };

      return receipt;
    },
  );
  const storage = {
    pending: vi.fn(async () => entry?.value),
    pendingEntry: vi.fn(async () => entry),
    acknowledged: vi.fn(async () => {
      entry = undefined;
    }),
    pin: vi.fn(async () => pin),
    unit: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    pendingSeen: vi.fn(async () => false),
    requiresRebase: vi.fn(async () => false),
    revision: vi.fn(async () => 0),
    removeLocalDrafts: vi.fn(async () => undefined),
    localDraft: vi.fn(async () => draft),
    saveLocalDraft: vi.fn(async () => {
      draft = undefined;
    }),
  };
  const recordRevoke = (ids: readonly string[], signer = next.deviceId) => {
    for (const id of ids) {
      members.delete(id);
    }

    const record: MembershipRecord = {
      version: 2,
      payload: {
        key: binding.key,
        ownerId: binding.ownerId,
        signer,
        epoch: 5,
        previous: checkpoint,
        change: { kind: 'revoke', deviceIds: [...ids] },
      },
      next: checkpoint,
      signature,
    };

    membership.verified.records = [record];
    membership.verified.head.rotating = true;
    membership.registry.phase = 'rotating';
  };
  const recordRotation = () => {
    membership.verified.head.rotating = false;
    membership.registry.phase = 'ready';
    membership.registry.key = { ...binding.key, generation: 3 };
    membership.verified.head.pin = { epoch: 6, checkpoint: encodeBytes(new Uint8Array(32).fill(6)) };

    return membership;
  };
  const changeAccess = vi.fn<Options['changeAccess']>(async (decision: AccessDecision) => {
    if ('ids' in decision && decision.ids.length) {
      recordRevoke(decision.ids);
    }

    return recordRotation();
  });
  const prepared = { ...pending(count), authorization: { ...value.authorization, deviceId: next.deviceId } };
  const id = crypto.randomUUID();
  const transport = {
    push: vi.fn(async (_write: PendingWrite) => undefined),
    pull: vi.fn(async () => ({
      protocol: 2,
      generation: pin.generation,
      epoch: pin.epoch,
      phase: 'ready',
      head: { cursor: pin.cursor, checkpoint: pin.checkpoint },
      events: [],
      more: false,
    })),
  };
  const replica = new SyncReplica(id, next.key, next.key.scope, {
    store: storage as unknown as ReplicaStorage,
    transport,
    digest: webCryptoDigest(crypto),
    authenticate: async () => undefined,
  });
  const options = {
    storage: storage as unknown as IndexedDbReplicaStorage,
    vault: { pinReplacement, advancePinRetirements } as unknown as IndexedDbVaultStorage,
    binding: next,
    id,
    signal: new AbortController().signal,
    current: vi.fn(),
    pull: vi.fn(async () => undefined),
    synchronize: vi.fn(async () => {
      await synchronizeVaultReplica({
        access: { storage: storage as unknown as IndexedDbReplicaStorage, replica, id },
        objectId: 'synthetic',
        flush: true,
        backed: false,
        current: () => undefined,
        onPending: () => undefined,
        onConflict: () => undefined,
      });
    }),
    primary: vi.fn(() => true),
    refresh: vi.fn(async () => structuredClone(membership)),
    consent: undefined as RetirementDraftConsent | undefined,
    flush: vi.fn(async () => {
      entry = undefined;
    }),
    openEnvelope: vi.fn<Options['openEnvelope']>(async () => 'Synthetic recovered value'),
    prepare: vi.fn<Options['prepare']>(async () => prepared),
    replace: vi.fn<Options['replace']>(async () => {
      entry = { version: 2, seen: false, value: prepared };
    }),
    onConflict: vi.fn(),
    changeAccess,
  };

  return {
    options,
    run: () => resumePinRetirement(options, membership),
    membership,
    receipt: () => receipt,
    value,
    entry: () => entry,
    setEntry: (newEntry: typeof entry) => (entry = newEntry),
    queueOrdinaryWrite: () => {
      entry = { value: prepared, version: 2, seen: false };
    },
    expectOrdinaryWriteSynced: () => {
      expect(transport.push).toHaveBeenCalledWith(prepared, expect.any(AbortSignal));
      expect(transport.pull).toHaveBeenCalled();
      expect(storage.acknowledged).toHaveBeenCalledWith(id, prepared.operationId);
      expect(entry).toBeUndefined();
    },
    draft: () => draft,
    showDraft: async (envelope: DataEnvelope) => {
      draft = envelope;

      const digest = await deviceDraftDigest(envelope);

      receipt.draft = { deviceId: binding.deviceId, digest };
    },
    editDraft: (envelope: DataEnvelope) => (draft = envelope),
    members,
    storage,
    pin,
    prepared,
    advancePinRetirements,
    changeAccess,
    recordRevoke,
    recordRotation,
  };
}

it.each([1, 2] as const)('acknowledges a lost receipt for %s objects only after verified history', async (count) => {
  const f = environment(count);

  f.options.pull.mockImplementationOnce(async () => {
    expect(f.storage.acknowledged).not.toHaveBeenCalled();
    f.setEntry({ value: f.value, version: 2, seen: true });
  });

  await expect(f.run()).resolves.toMatchObject({ reviewing: false });

  expect(f.storage.acknowledged).toHaveBeenCalledWith(f.options.id, f.value.operationId);
  expect(f.options.prepare).not.toHaveBeenCalled();
  expect(f.changeAccess).toHaveBeenCalledWith({
    ids: [binding.deviceId, possiblyApproved],
    checkpoint,
  });

  expect(f.receipt().retirements).toEqual([{ deviceId: uncertain, approvalEpoch: 8 }]);
  expect(f.members.get(backup)?.memberKind).toBe('recovery');
});

it.each([1, 2] as const)(
  're-prepares unpublished writes for %s objects from their local-only generation',
  async (count) => {
    const f = environment(count);

    await expect(f.run()).resolves.toMatchObject({ reviewing: false });

    const members = syncWriteMembers(f.value);

    expect(f.options.openEnvelope.mock.calls).toEqual(members.map(({ envelope }) => [envelope]));
    expect(f.options.replace).toHaveBeenCalledWith(f.value.operationId, f.prepared);
    expect(f.options.flush.mock.invocationCallOrder[0]).toBeLessThan(f.changeAccess.mock.invocationCallOrder[0]);
  },
);

it.each(['revision', 'compacted history', 'partial batch'] as const)(
  'keeps a pending write for review after %s',
  async (reason) => {
    const f = environment(2);

    if (reason === 'revision') {
      f.storage.revision.mockResolvedValue(1);
      f.pin.cursor = 1;
    } else {
      f.setEntry({
        value: f.value,
        version: 2,
        seen: false,
        ...(reason === 'compacted history' ? { needsRebase: true } : { observed: 1 }),
      });
    }

    await expect(f.run()).resolves.toMatchObject({ reviewing: true });

    expect(f.entry()?.value).toBe(f.value);
    expect(f.options.onConflict).toHaveBeenCalledWith({
      operationId: f.value.operationId,
      ...(reason === 'revision' ? {} : { outcomeUnknown: true }),
    });

    expect(f.options.replace).not.toHaveBeenCalled();
    expect(f.storage.acknowledged).not.toHaveBeenCalled();
  },
);

it('leaves the re-prepared write durable on response loss and waits before retiring', async () => {
  const f = environment();

  f.options.flush.mockRejectedValueOnce(new VaultError('unavailable'));

  await expect(f.run()).rejects.toMatchObject({ code: 'unavailable' });

  expect(f.entry()?.value).toBe(f.prepared);
  expect(f.changeAccess).not.toHaveBeenCalled();

  await expect(f.run()).resolves.toMatchObject({ reviewing: false });

  expect(f.options.synchronize).toHaveBeenCalledTimes(1);
  expect(f.options.replace).toHaveBeenCalledTimes(1);
  expect(f.changeAccess).toHaveBeenCalledTimes(1);
});

it.each(['revoke', 'rotate'] as const)('resumes after the signed %s response is lost', async (lost) => {
  const f = environment();

  f.setEntry(undefined);
  f.changeAccess.mockImplementationOnce(async (decision) => {
    if ('ids' in decision) {
      f.recordRevoke(decision.ids);
    }

    if (lost === 'rotate') {
      f.recordRotation();
    }

    throw new VaultError('unavailable');
  });

  await expect(f.run()).resolves.toMatchObject({ reviewing: false });

  expect(f.options.synchronize).toHaveBeenCalledOnce();
  expect(f.options.refresh).toHaveBeenCalledOnce();
  expect(f.receipt().pendingAccounted).toBe(true);
  expect(f.changeAccess.mock.calls.slice(1)).toEqual(lost === 'revoke' ? [[{ ids: [], checkpoint }]] : []);
  expect(f.receipt().retirements).toEqual([{ deviceId: uncertain, approvalEpoch: 8 }]);
  expect(f.members.has(backup)).toBe(true);

  f.membership.verified.head.pin.epoch = 8;

  await expect(f.run()).resolves.toMatchObject({ reviewing: false });

  expect(f.receipt().retirements).toEqual([]);
});

it('removes only the consented ciphertext, and preserves a late different draft before any retirement', async () => {
  const f = environment();
  const [{ envelope }] = syncWriteMembers(f.value);

  await f.showDraft(envelope);

  const newer = { ...envelope, context: { ...envelope.context, revision: 2 } };

  f.editDraft(newer);
  f.queueOrdinaryWrite();

  const deferred = await f.run();

  expect(deferred).toMatchObject({ deferred: { reason: 'draft-consent-required' } });
  f.expectOrdinaryWriteSynced();
  expect(f.options.synchronize).toHaveBeenCalledOnce();
  expect(f.storage.saveLocalDraft).not.toHaveBeenCalled();
  expect(f.storage.removeLocalDrafts).toHaveBeenCalledWith(
    expect.any(String),
    expect.arrayContaining([expect.stringContaining('kept-change-v1')]),
  );

  expect(f.changeAccess).not.toHaveBeenCalled();
  expect(f.draft()).toBe(newer);

  if (deferred.deferred?.reason !== 'draft-consent-required') {
    throw new Error('Expected a draft consent request');
  }

  f.options.consent = deferred.deferred.consent;

  await expect(f.run()).resolves.toMatchObject({ reviewing: false });

  expect(f.storage.saveLocalDraft).toHaveBeenCalledWith(
    expect.any(String),
    newer,
    undefined,
    f.options.current,
    f.options.id,
  );

  expect(f.draft()).toBeUndefined();
});

it('reserves one history delivery before initiating a revoke', async () => {
  const f = environment();

  f.queueOrdinaryWrite();
  f.membership.registry.history = history(64);

  await expect(f.run()).resolves.toMatchObject({ deferred: { reason: 'history-limit' } });

  f.expectOrdinaryWriteSynced();

  expect(f.options.synchronize).toHaveBeenCalledOnce();

  expect(f.changeAccess).not.toHaveBeenCalled();
  expect(f.advancePinRetirements).not.toHaveBeenCalled();

  f.membership.registry.history = history(63);

  await expect(f.run()).resolves.toMatchObject({ reviewing: false });

  expect(f.changeAccess).toHaveBeenCalledTimes(1);
});

it('gives ordinary writes their usual chance to sync and waits for primary unlock before revoking', async () => {
  const f = environment();

  f.queueOrdinaryWrite();
  f.options.primary.mockReturnValue(false);

  await expect(f.run()).resolves.toMatchObject({ deferred: { reason: 'primary-required' } });

  f.expectOrdinaryWriteSynced();

  expect(f.options.synchronize).toHaveBeenCalledOnce();
  expect(f.options.replace).not.toHaveBeenCalled();
  expect(f.options.flush).not.toHaveBeenCalled();
  expect(f.changeAccess).not.toHaveBeenCalled();
  expect(f.entry()).toBeUndefined();
  expect(f.receipt().retirements).toHaveLength(4);

  f.options.primary.mockReturnValue(true);

  await f.run();

  expect(f.changeAccess).toHaveBeenCalledOnce();
  expect(f.receipt().retirements).toEqual([{ deviceId: uncertain, approvalEpoch: 8 }]);
});

it.each([0, 403, 408, 429, 503])('defers on retirement HTTP %i and retries after ordinary sync', async (status) => {
  const f = environment();

  f.queueOrdinaryWrite();
  f.changeAccess.mockRejectedValueOnce(new HttpErrorResponse({ status }));

  await expect(f.run()).resolves.toMatchObject({ deferred: { reason: 'retry' } });

  f.expectOrdinaryWriteSynced();
  expect(f.options.synchronize).toHaveBeenCalledOnce();
  expect(f.options.refresh).toHaveBeenCalledOnce();
  expect(f.receipt().retirements).toHaveLength(4);

  await f.run();

  expect(f.options.synchronize).toHaveBeenCalledTimes(2);
  expect(f.receipt().retirements).toEqual([{ deviceId: uncertain, approvalEpoch: 8 }]);
});

it.each(['revoke', 'rotate', 'receipt'] as const)('reconciles a competing %s from the verified log', async (race) => {
  const f = environment();

  f.queueOrdinaryWrite();

  if (race === 'receipt') {
    f.advancePinRetirements.mockRejectedValueOnce(new VaultError('revision-conflict'));
  } else {
    f.changeAccess.mockImplementationOnce(async (decision) => {
      if ('ids' in decision) {
        f.recordRevoke(decision.ids, otherBrowser);
      }

      if (race === 'rotate') {
        f.recordRotation();
      }

      return Promise.reject(new HttpErrorResponse({ status: 409 }));
    });
  }

  await expect(f.run()).resolves.toMatchObject({ reviewing: false });

  f.expectOrdinaryWriteSynced();
  expect(f.options.synchronize).toHaveBeenCalledOnce();
  expect(f.options.refresh).toHaveBeenCalledOnce();
  expect(f.members.has(binding.deviceId)).toBe(false);
  expect(f.members.has(backup)).toBe(true);
  expect(f.members.has(otherBrowser)).toBe(true);
  expect(f.receipt().retirements).toEqual([{ deviceId: uncertain, approvalEpoch: 8 }]);
});

it('preserves an actual revocation and fails closed on an integrity error', async () => {
  const f = environment();

  f.setEntry(undefined);
  f.changeAccess.mockRejectedValueOnce(new HttpErrorResponse({ status: 403 }));
  f.options.refresh.mockRejectedValueOnce(new VaultError('recovery-required'));

  await expect(f.run()).rejects.toMatchObject({ code: 'recovery-required' });

  f.changeAccess.mockRejectedValueOnce(new VaultError('corrupt'));

  await expect(f.run()).rejects.toMatchObject({ code: 'corrupt' });

  expect(f.receipt().retirements).toHaveLength(4);
});

it('keeps writes paused after a verified revoke until rotation succeeds', async () => {
  const f = environment();

  f.setEntry(undefined);
  f.changeAccess.mockImplementationOnce(async (decision) => {
    if ('ids' in decision) {
      f.recordRevoke(decision.ids);
    }

    return Promise.reject(new HttpErrorResponse({ status: 503 }));
  });

  f.changeAccess.mockRejectedValueOnce(new HttpErrorResponse({ status: 0 }));

  await expect(f.run()).resolves.toMatchObject({ deferred: { reason: 'retry' } });

  expect(f.membership.registry.phase).toBe('rotating');
  expect(f.options.synchronize).toHaveBeenCalledOnce();
  expect(f.receipt().retirements).toHaveLength(4);

  await f.run();

  expect(f.options.synchronize).toHaveBeenCalledOnce();
  expect(f.membership.registry.phase).toBe('ready');

  await f.run();

  expect(f.options.synchronize).toHaveBeenCalledTimes(2);
  expect(f.receipt().retirements).toEqual([{ deviceId: uncertain, approvalEpoch: 8 }]);
});
