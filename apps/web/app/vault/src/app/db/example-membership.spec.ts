/* eslint-disable max-lines -- Membership and bootstrap regressions share signed roster fixtures. */
import { z } from 'zod';
import { HttpErrorResponse } from '@angular/common/http';
import {
  membershipRecipient,
  membershipRecordSchema,
  recoveryApprovalSchema,
  verifyMembershipRecord,
  type DeliveryBinding,
  type DeviceChallenge,
  type MembershipPin,
  type MembershipRecord,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import { encodeBytes, membershipCrypto, WebCryptoDevices, type DeviceCustody } from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage } from '@visomi-stack/web-frontend-db/storage';

import type { ClientDatabase } from '../shared/db/database';
import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { vaultLocalKey, vaultPrivatePath } from './vault-contracts';
import {
  membershipChange,
  readVaultMembership,
  updateVaultMembership,
  wasBudgetRotated,
  type CheckedMembership,
} from './example-membership';
import { ExamplePairingEnrollment } from './example-pairing-enrollment';
import { ExampleRecoverySetup } from './example-recovery-setup';
import { HouseholdRemovalUnconfirmed } from './vault-membership-removal';

async function fixture(enrolled: boolean, method: WrappingContext['method'] = 'passkey-prf', recoveryCount = 0) {
  const runtime = membershipCrypto(crypto);
  const devices = new WebCryptoDevices(crypto);
  const identity = await devices.createIdentity();
  const keys = await devices.publicKeys(identity);
  const target = {
    product: 'synthetic-example' as const,
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    objectId: crypto.randomUUID(),
  };
  const path = vaultPrivatePath(target);
  const binding: WrappingContext = {
    key: { ...vaultLocalKey(target), generation: 1 },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://vault.example.test',
    method,
    ...(method === 'passkey-prf' && { use: 'personal' as const }),
    methodId: 'AQ',
  };
  const challenge = (deviceId: string): DeviceChallenge => ({
    format: 'visomi.device-enrollment',
    version: 1,
    ownerId: binding.ownerId,
    deviceId,
    key: binding.key,
    keys,
    requestId: crypto.randomUUID(),
    challenge: encodeBytes(new Uint8Array(32)),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  const primary = await devices.prove(identity, challenge(binding.deviceId));
  const peer = await devices.prove(identity, challenge(crypto.randomUUID()));
  const bootstrap = await devices.signMembership(identity, {
    ownerId: binding.ownerId,
    signer: binding.deviceId,
    key: binding.key,
    epoch: 1,
    previous: null,
    change: { kind: 'bootstrap', proof: primary, memberKind: 'device' },
  });
  const first = await verifyMembershipRecord(runtime, bootstrap);
  const records = [bootstrap];
  let head = first;

  if (enrolled) {
    const recipient = await membershipRecipient(runtime, peer, binding.key);
    const delivery = await devices.seal(new Uint8Array(32), recipient);
    const payload = membershipChange(binding, first, { kind: 'approve', proof: peer, delivery, memberKind: 'device' });
    const record = await devices.signMembership(identity, payload, first);

    const joined = await verifyMembershipRecord(runtime, record, first);

    head = joined;
    records.push(record);
  }

  const recoveries = [];

  for (let index = 0; index < recoveryCount; index++) {
    const proof = await devices.prove(identity, challenge(crypto.randomUUID()));
    const recipient = await membershipRecipient(runtime, proof, binding.key);
    const delivery = await devices.seal(new Uint8Array(32), recipient);
    const payload = membershipChange(binding, head, { kind: 'approve', proof, delivery, memberKind: 'recovery' });
    const record = await devices.signMembership(identity, payload, head);

    const next = await verifyMembershipRecord(runtime, record, head);

    head = next;
    recoveries.push(proof.deviceId);
    records.push(record);
  }

  const roster = {
    key: binding.key,
    epoch: head.pin.epoch,
    phase: 'ready',
    objectBackup: true,
    membership: { ownerId: binding.ownerId, records },
    devices: [...head.members.values()].map(({ challenge: memberChallenge }) => ({
      id: memberChallenge.deviceId,
      ownerId: memberChallenge.ownerId,
      ...memberChallenge.keys,
      revokedAt: null,
    })),
  };
  let pin: MembershipPin | undefined = first.pin;
  const storage = {
    membershipPin: async () => pin,
    advanceMembership: vi.fn(async (_id: string, previous: MembershipPin | undefined, next: MembershipPin) => {
      expect(previous).toEqual(pin);
      pin = next;
    }),
    close: vi.fn(),
  } as unknown as IndexedDbReplicaStorage;
  const custody = {
    publicKeys: async () => keys,
    signMembership: devices.signMembership.bind(devices, identity),
    prove: devices.prove.bind(devices, identity),
    openMembership: devices.open.bind(devices, identity.encryption.privateKey),
  } as unknown as DeviceCustody;
  const vault = {
    canResume: () => true,
    requirePrimary: vi.fn(),
    resume: () => true,
    device: async () => custody,
    deliver: (_binding: WrappingContext, recipient: DeliveryBinding) => devices.seal(new Uint8Array(32), recipient),
    advanceGeneration: vi.fn(),
  };
  const api = {
    vault: vi.fn(async (request: string, body?: unknown): Promise<unknown> => {
      if (request === `${path}/devices`) {
        return roster;
      }

      if (request.endsWith('/devices/request')) {
        const requested = body as Pick<DeviceChallenge, 'deviceId' | 'keys'>;

        return { ...challenge(requested.deviceId), keys: requested.keys };
      }

      const record = membershipRecordSchema.parse(body);
      const state = { generation: record.payload.key.generation, epoch: record.payload.epoch };

      return record.payload.change.kind === 'revoke'
        ? { ...state, phase: 'rotating', checkpoint: record.next, removalRequested: [] }
        : state;
    }),
  };
  const signal = new AbortController().signal;
  const context = { binding, custody, storage, signal, id: 'synthetic-replica' };
  const refresh = (committed?: CheckedMembership) =>
    readVaultMembership(api as unknown as DatabaseHttp, vault as unknown as VaultSession, path, context, {
      expected: binding.key,
      committed,
    });

  return { api, vault, target, path, context, peer, head, refresh, roster, recoveries };
}

it('rejects a roster without signed membership before advancing the local pin', async () => {
  const { api, context, refresh, roster } = await fixture(false);

  api.vault.mockResolvedValueOnce({ ...roster, membership: undefined });

  await expect(refresh()).rejects.toMatchObject({ name: 'ZodError' });

  expect(context.storage.advanceMembership).not.toHaveBeenCalled();
});

it('reads and verifies the approver roster once for the PAKE pin and the signed approval', async () => {
  const { api, vault, target, path, context, peer, head } = await fixture(false);
  const { binding, signal, storage } = context;
  const enrollment = new ExamplePairingEnrollment({
    api: api as unknown as DatabaseHttp,
    vault: vault as unknown as VaultSession,
    database: { replica: async () => storage } as unknown as ClientDatabase,
    crypto,
    rpId: 'vault.example.test',
    path,
    backed: true,
    target,
    use: 'personal',
  });
  const authenticate = vi.fn();

  await expect(
    enrollment.approve(peer, binding.ownerId, signal, {
      existing: binding,
      verification: authenticate,
      takePin: () => undefined,
    }),
  ).resolves.toBe('approved');

  expect(api.vault.mock.calls.map(([request]) => request)).toEqual([`${path}/devices`, `${path}/devices/approve`]);
  expect(api.vault.mock.calls[0]).toEqual([`${path}/devices`, undefined, signal, 'GET', { waitIfLimited: true }]);
  expect(authenticate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ membership: head.pin }));
  expect(api.vault.mock.calls[1][1]).toMatchObject({
    payload: { previous: head.pin.checkpoint, change: { kind: 'approve', proof: peer } },
  });
});

it.each([
  { use: 'household', household: undefined },
  { use: 'personal', household: true },
] as const)('rejects a mismatched roster for a $use pairing target', async ({ use, household }) => {
  const { api, target, path, context, vault } = await fixture(false);
  const { binding, signal, storage } = context;
  const roster = await api.vault(`${path}/devices`);
  const enrollment = new ExamplePairingEnrollment({
    api: api as unknown as DatabaseHttp,
    database: { replica: async () => storage } as unknown as ClientDatabase,
    vault: vault as unknown as VaultSession,
    crypto,
    rpId: 'vault.example.test',
    target,
    path,
    backed: true,
    use,
  });

  api.vault.mockResolvedValueOnce({ ...(roster as object), household });

  await expect(enrollment.roster(binding.ownerId, signal)).rejects.toMatchObject({ code: 'recovery-required' });
});

it('uses one roster for revoke and rotate', async () => {
  const { api, vault, path, context, peer, head, refresh } = await fixture(true, 'pin-argon2id');
  const registry = await updateVaultMembership(
    api as unknown as DatabaseHttp,
    path,
    context,
    { ids: [peer.deviceId], checkpoint: head.pin.checkpoint },
    refresh,
  );

  expect(registry.key.generation).toBe(2);
  expect(vault.advanceGeneration).toHaveBeenCalledOnce();
  expect(api.vault.mock.calls.map(([request]) => request)).toEqual([
    `${path}/devices`,
    `${path}/devices/revoke`,
    `${path}/devices/rotate`,
  ]);
  const revoked = membershipRecordSchema.parse(api.vault.mock.calls[1][1]);

  expect(api.vault.mock.calls[2][1]).toMatchObject({ payload: { previous: revoked.next } });
});

it('uses the current signed Household head after a concurrent approval rejects removal', async () => {
  const { api, path, context, peer, head, refresh, roster, recoveries } = await fixture(true, 'pin-argon2id', 1);
  const [recovery] = recoveries;
  const earlierRecords = roster.membership.records.slice(0, -1);
  const review = {
    ids: [peer.deviceId],
    checkpoint: earlierRecords.at(-1)!.next,
    householdMemberId: 'synthetic-member',
  };
  const latest = { ...roster, household: true };
  let serverRoster = {
    ...latest,
    epoch: roster.epoch - 1,
    membership: { ...roster.membership, records: earlierRecords },
    devices: roster.devices.filter(({ id }) => id !== recovery),
  };
  const rejection = new HttpErrorResponse({ status: 409, error: { error: 'device_state_conflict' } });
  const endpoint = `${path}/devices/household/members/${review.householdMemberId}/remove`;
  const send = api.vault.getMockImplementation()!;

  api.vault.mockImplementation(async (request, body) => {
    if (request === `${path}/devices`) {
      return serverRoster;
    }

    if (request === endpoint && serverRoster !== latest) {
      serverRoster = latest;

      return Promise.reject(rejection);
    }

    return send(request, body);
  });

  const update = (decision: typeof review) =>
    updateVaultMembership(api as unknown as DatabaseHttp, path, context, decision, refresh);

  await expect(update(review)).rejects.toBe(rejection);

  expect(api.vault.mock.calls.map(([request]) => request)).toEqual([`${path}/devices`, endpoint]);

  await expect(
    update({ ...review, ids: [peer.deviceId, recovery], checkpoint: head.pin.checkpoint }),
  ).resolves.toMatchObject({
    key: { generation: 2 },
  });

  expect(api.vault.mock.calls.map(([request]) => request)).toEqual([
    `${path}/devices`,
    endpoint,
    `${path}/devices`,
    endpoint,
    `${path}/devices/rotate`,
  ]);

  expect(api.vault.mock.calls[3][1]).toMatchObject({
    payload: { previous: head.pin.checkpoint, change: { kind: 'revoke', deviceIds: [peer.deviceId, recovery].sort() } },
  });
});

it.each([
  { stage: 'removal', status: 403, unconfirmed: false },
  { stage: 'removal', status: 0, unconfirmed: true },
  { stage: 'rotation', status: 409, unconfirmed: true },
])(
  'reports a Household $stage failure ($status) without replaying the write',
  async ({ stage, status, unconfirmed }) => {
    const { api, path, context, peer, head, refresh } = await fixture(true, 'pin-argon2id');
    const decision = { ids: [peer.deviceId], checkpoint: head.pin.checkpoint, householdMemberId: 'synthetic-member' };
    const removal = `${path}/devices/household/members/${decision.householdMemberId}/remove`;
    const rotation = `${path}/devices/rotate`;
    const failure = new HttpErrorResponse({ status });
    const send = api.vault.getMockImplementation()!;

    api.vault.mockImplementation(async (request, body) => {
      if (request === (stage === 'removal' ? removal : rotation)) {
        return Promise.reject(failure);
      }

      return send(request, body);
    });

    const operation = updateVaultMembership(api as unknown as DatabaseHttp, path, context, decision, refresh);

    if (unconfirmed) {
      await expect(operation).rejects.toBeInstanceOf(HouseholdRemovalUnconfirmed);
    } else {
      await expect(operation).rejects.toBe(failure);
    }

    const writes = api.vault.mock.calls.filter(([, body]) => body !== undefined).map(([request]) => request);

    expect(writes).toEqual(stage === 'removal' ? [removal] : [removal, rotation]);
  },
);

it.each([
  { stage: 'removal', result: 'success' },
  { stage: 'rotation', result: 'success' },
  { stage: 'removal', result: 'rate-limited again' },
  { stage: 'rotation', result: 'rate-limited again' },
  { stage: 'removal', result: 'canceled' },
  { stage: 'rotation', result: 'canceled' },
])('handles a rate-limited Household $stage ($result)', async ({ stage, result }) => {
  const { api, path, context, peer, head, refresh } = await fixture(true, 'pin-argon2id');
  const review = new AbortController();
  const decision = {
    ids: [peer.deviceId],
    checkpoint: head.pin.checkpoint,
    householdMemberId: 'synthetic-member',
    retrySignal: review.signal,
  };
  const removal = `${path}/devices/household/members/${decision.householdMemberId}/remove`;
  const endpoint = stage === 'removal' ? removal : `${path}/devices/rotate`;
  const failure = new HttpErrorResponse({ status: 429 });
  const send = api.vault.getMockImplementation()!;
  const calls = () => api.vault.mock.calls.filter(([request]) => request === endpoint);

  api.vault.mockImplementation(async (request, body) => {
    if (request === endpoint && (calls().length === 1 || result === 'rate-limited again')) {
      return Promise.reject(failure);
    }

    return send(request, body);
  });

  vi.useFakeTimers();

  try {
    const operation = updateVaultMembership(api as unknown as DatabaseHttp, path, context, decision, refresh);
    let outcome: PromiseLike<void>;

    if (result === 'success') {
      outcome = expect(operation).resolves.toMatchObject({ key: { generation: 2 } });
    } else if (stage === 'removal') {
      outcome = expect(operation).rejects.toBe(failure);
    } else {
      outcome = expect(operation).rejects.toBeInstanceOf(HouseholdRemovalUnconfirmed);
    }

    await vi.waitFor(() => expect(calls()).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(59_000);

    expect(calls()).toHaveLength(1);

    if (result === 'canceled') {
      review.abort();

      await outcome;

      await vi.runOnlyPendingTimersAsync();

      expect(calls()).toHaveLength(1);

      return;
    }

    await vi.runOnlyPendingTimersAsync();

    await outcome;

    expect(calls()).toHaveLength(2);
    expect(calls()[1][1]).toBe(calls()[0][1]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  { phase: 'revoke', stale: false },
  { phase: 'rotate', stale: false },
  { phase: 'revoke', stale: true },
] as const)('handles a rate-limited $phase with a stale checkpoint = $stale', async ({ phase, stale }) => {
  const { api, vault, path, context, peer, head, refresh } = await fixture(true, 'pin-argon2id');
  const send = api.vault.getMockImplementation()!;
  const endpoint = `${path}/devices/${phase}`;
  const calls = () => api.vault.mock.calls.filter(([request]) => request === endpoint);

  api.vault.mockImplementation(async (request, body) => {
    if (request === endpoint && calls().length === 1) {
      return Promise.reject(new HttpErrorResponse({ status: 429 }));
    }

    return send(request, body);
  });

  vi.useFakeTimers();

  try {
    const operation = updateVaultMembership(
      api as unknown as DatabaseHttp,
      path,
      context,
      { ids: [peer.deviceId], checkpoint: head.pin.checkpoint },
      refresh,
    );
    const outcome = stale
      ? expect(operation).rejects.toMatchObject({ code: 'revision-conflict' })
      : expect(operation).resolves.toMatchObject({ key: { generation: 2 } });

    await vi.waitFor(() => expect(calls()).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(59_000);

    expect(calls()).toHaveLength(1);
    expect(vault.advanceGeneration).not.toHaveBeenCalled();

    if (stale) {
      vi.spyOn(context.storage, 'membershipPin').mockResolvedValueOnce({
        ...head.pin,
        checkpoint: 'changed-checkpoint',
      });
    }

    await vi.runOnlyPendingTimersAsync();

    await outcome;

    if (stale) {
      expect(calls()).toHaveLength(1);
      expect(vault.advanceGeneration).not.toHaveBeenCalled();
    } else {
      expect(calls()).toHaveLength(2);
      expect(calls()[1][1]).toBe(calls()[0][1]);
      expect(vault.advanceGeneration).toHaveBeenCalledOnce();
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each(['success', 'lost response', 'unverified', 'rejected'] as const)(
  'targets only the selected backup and reconciles both records (%s)',
  async (outcome) => {
    const { api, path, context, head, refresh, roster, recoveries } = await fixture(false, 'pin-argon2id', 3);
    const [oldId, newId, otherId] = recoveries;
    const send = api.vault.getMockImplementation()!;

    api.vault.mockImplementation(async (url, body) => {
      if (!url.endsWith('/replace-recovery')) {
        return send(url, body);
      }

      if (outcome === 'rejected') {
        return Promise.reject(new HttpErrorResponse({ status: 409 }));
      }

      const { revoke, rotate } = body as { revoke: MembershipRecord; rotate: MembershipRecord };
      const intermediate = await verifyMembershipRecord(membershipCrypto(crypto), revoke, head);
      const final = await verifyMembershipRecord(membershipCrypto(crypto), rotate, intermediate);

      expect(revoke.payload.change).toEqual({ kind: 'revoke', deviceIds: [oldId] });
      expect([...final.members.keys()]).toEqual([context.binding.deviceId, newId, otherId]);
      roster.membership.records.push(revoke, rotate);
      roster.epoch = final.pin.epoch;
      roster.key = final.key;
      roster.devices = roster.devices
        .filter(({ id }) => id !== oldId)
        .map((device) => ({
          ...device,
          ...(device.id === newId ? { recoveryCopyAvailable: true } : {}),
        }));

      if (outcome === 'lost response') {
        return Promise.reject(new HttpErrorResponse({ status: 0 }));
      }

      return {};
    });

    const decision = {
      recoveryReplacement: {
        oldId,
        newId: outcome === 'unverified' ? crypto.randomUUID() : newId,
        checkpoint: head.pin.checkpoint,
      },
    };
    const operation = updateVaultMembership(api as unknown as DatabaseHttp, path, context, decision, refresh);

    if (outcome === 'success' || outcome === 'lost response') {
      await expect(operation).resolves.toMatchObject({ phase: 'ready' });
    } else {
      await expect(operation).rejects.toBeDefined();
    }

    expect(api.vault.mock.calls.map(([url]) => url)).toEqual(
      outcome === 'unverified'
        ? [`${path}/devices`]
        : [`${path}/devices`, `${path}/devices/replace-recovery`, `${path}/devices`],
    );
  },
  30_000,
);

it('rotates an exhausted generation with signed deliveries for the entire current roster', async () => {
  const { api, vault, path, context, head, refresh } = await fixture(true, 'pin-argon2id');
  const registry = await updateVaultMembership(
    api as unknown as DatabaseHttp,
    path,
    context,
    { budgetGeneration: 1 },
    refresh,
  );
  const rotation = membershipRecordSchema.parse(api.vault.mock.calls[1][1]);

  expect(api.vault.mock.calls.map(([request]) => request)).toEqual([`${path}/devices`, `${path}/devices/rotate`]);
  expect(rotation.payload).toMatchObject({
    previous: head.pin.checkpoint,
    key: { generation: 2 },
    change: { kind: 'rotate', deliveries: expect.arrayContaining([expect.any(Object), expect.any(Object)]) },
  });

  expect(registry.devices).toHaveLength(2);
  expect(vault.advanceGeneration).toHaveBeenCalledOnce();
  expect(wasBudgetRotated({ head, records: registry.membership.records }, 1)).toBe(true);
});

it.each([false, true])(
  'rotates within the 64-delivery limit after a full roster (retire=%s)',
  async (retire) => {
    const { api, path, context, peer, head, refresh, recoveries } = await fixture(true, 'pin-argon2id', 62);
    const result = await updateVaultMembership(
      api as unknown as DatabaseHttp,
      path,
      context,
      retire ? { ids: [peer.deviceId], checkpoint: head.pin.checkpoint } : { budgetGeneration: 1 },
      refresh,
    );

    const change = result.membership.records.at(-1)?.payload.change;

    if (change?.kind !== 'rotate') {
      throw new Error('Missing signed rotation');
    }

    expect(change.deliveries).toHaveLength(retire ? 63 : 64);
    expect(change.deliveries.map(({ binding: recipient }) => recipient.deviceId)).toEqual(
      expect.arrayContaining(recoveries),
    );
  },
  45_000,
);

it.each(['success', 'lost receipt', 'old gateway'] as const)(
  'reconciles recovery approval after acknowledgement (%s)',
  async (outcome) => {
    const { api, vault, path, context, head, roster } = await fixture(false);
    const send = api.vault.getMockImplementation()!;
    const approveRecovery: DatabaseHttp['approveRecovery'] = (scope, body) =>
      api.vault(`${scope}/devices/approve`, body);
    const recovery = new ExampleRecoverySetup(
      { ...api, approveRecovery } as unknown as DatabaseHttp,
      vault as unknown as VaultSession,
      {} as ClientDatabase,
      document,
    );

    api.vault.mockImplementation(async (url, body) => {
      if (!url.endsWith('/approve')) {
        return send(url, body);
      }

      if (outcome === 'old gateway') {
        // The old contract accepts only a strict signed record and rejects the additional copy field.
        expect(membershipRecordSchema.safeParse(body).success).toBe(false);

        return Promise.reject(new HttpErrorResponse({ status: 400, error: { error: 'request_invalid' } }));
      }

      const { recoveryCopy, ...record } = recoveryApprovalSchema.parse(body);
      const next = await verifyMembershipRecord(membershipCrypto(crypto), record, head);

      expect(recoveryCopy?.membership).toEqual(next.pin);
      roster.epoch = next.pin.epoch;
      roster.membership.records.push(record);
      roster.devices = [...next.members.values()].map(({ challenge }) => ({
        id: challenge.deviceId,
        ownerId: challenge.ownerId,
        ...challenge.keys,
        revokedAt: null,
        ...(challenge.deviceId === recoveryCopy?.recipient.deviceId ? { recoveryCopyAvailable: true } : {}),
      }));

      if (outcome === 'lost receipt') {
        return Promise.reject(new HttpErrorResponse({ status: 0 }));
      }

      return { epoch: next.pin.epoch, generation: next.key.generation };
    });

    const issue = recovery.enroll(path, context);

    await vi.waitFor(() => expect(recovery.passphrase().split(' ').length).toBe(12), { timeout: 15_000 });

    const writeText = vi.fn().mockResolvedValue(undefined);

    await recovery.copyWords({ writeText });

    expect(writeText.mock.calls[0]?.[0] === recovery.passphrase()).toBe(true);
    expect(recovery.wordsSaved()).toBe(false);
    expect(recovery.confirmRecovery()).toBe(false);
    expect(api.vault).toHaveBeenCalledTimes(2);

    recovery.wordsSaved.set(true);

    expect(recovery.confirmRecovery()).toBe(true);

    if (outcome === 'old gateway') {
      await expect(issue).rejects.toMatchObject({ status: 400, error: { error: 'request_invalid' } });

      expect(roster.epoch).toBe(head.pin.epoch);
      expect(roster.devices).toHaveLength(1);
      expect(recovery.status.notice()).not.toContain('ready');
    } else {
      const committed = await issue;

      expect(committed.verified.head.pin.epoch).toBe(head.pin.epoch + 1);
      expect(committed.registry.devices).toHaveLength(2);
    }

    expect(recovery.passphrase().length).toBe(0);
    expect(recovery.wordsSaved()).toBe(false);
    expect(api.vault.mock.calls.map(([request]) => request)).toEqual([
      `${path}/devices`,
      `${path}/devices/request`,
      `${path}/devices/approve`,
      `${path}/devices`,
    ]);
  },
  30_000,
);

it.each(['cancellation', 'pagehide', 'idle'] as const)(
  'clears words after %s and ignores a pending clipboard write',
  async (reason) => {
    const { api, vault, path, context } = await fixture(false);
    const recovery = new ExampleRecoverySetup(
      api as unknown as DatabaseHttp,
      vault as unknown as VaultSession,
      {} as ClientDatabase,
      document,
    );
    const lifetime = new AbortController();
    const issue = recovery.enroll(path, { ...context, signal: lifetime.signal });
    const code = reason === 'cancellation' ? 'cancelled' : 'recovery_setup_expired';
    const cancelled = expect(issue).rejects.toMatchObject({ code });
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });

    try {
      await vi.waitFor(() => expect(recovery.passphrase().length > 0).toBe(true), { timeout: 15_000 });

      const late = recovery.copyWords({ writeText: () => promise });

      switch (reason) {
        case 'pagehide':
          window.dispatchEvent(new Event('pagehide'));
          break;
        case 'idle': {
          const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300_000);

          try {
            document.dispatchEvent(new Event('visibilitychange'));
          } finally {
            time.mockRestore();
          }
          break;
        }
        case 'cancellation':
          lifetime.abort();
          break;
      }

      expect(recovery.passphrase().length).toBe(0);

      await cancelled;

      resolve();

      await late;

      expect(recovery.passphrase().length).toBe(0);
      expect(recovery.wordsSaved()).toBe(false);
      expect(recovery.copyStatus()).toBeNull();
    } finally {
      lifetime.abort();

      await cancelled;
    }
  },
  30_000,
);

it('defers a signed passkey rotation during refresh and applies it on explicit unlock', async () => {
  const { api, vault, path, context, peer, head, refresh } = await fixture(true);
  let rotated: CheckedMembership | undefined;
  const refreshInBackground = (committed?: CheckedMembership) => {
    if (committed?.registry.key.generation === 2) {
      rotated = committed;
    }

    return refresh(committed);
  };

  await expect(
    updateVaultMembership(
      api as unknown as DatabaseHttp,
      path,
      context,
      { ids: [peer.deviceId], checkpoint: head.pin.checkpoint },
      refreshInBackground,
    ),
  ).rejects.toMatchObject({ code: 'unlock-to-update' });

  expect(vault.advanceGeneration).not.toHaveBeenCalled();
  expect(rotated?.registry.key.generation).toBe(2);

  const result = await readVaultMembership(
    api as unknown as DatabaseHttp,
    vault as unknown as VaultSession,
    path,
    context,
    { expected: context.binding.key, committed: rotated, allowPasskey: true },
  );

  expect(result.binding?.key.generation).toBe(2);
  expect(vault.advanceGeneration).toHaveBeenCalledExactlyOnceWith(
    context.binding,
    result.binding,
    expect.any(Uint8Array),
    true,
  );
});

it('leaves a vault uninitialized when the older gateway rejects the recovery copy field', async () => {
  const { api, vault, path, context } = await fixture(false);
  const request = api.vault.getMockImplementation()!;
  const legacyBootstrap = z.strictObject({
    primary: membershipRecordSchema,
    recovery: membershipRecordSchema.optional(),
  });
  const commitBootstrap = vi.fn();
  const storage = {
    ...context.storage,
    bootstrapAttempt: vi.fn().mockResolvedValue(undefined),
    stageBootstrap: vi.fn((_: string, attempt: unknown) => Promise.resolve(attempt)),
  };
  const recovery = new ExampleRecoverySetup(
    api as unknown as DatabaseHttp,
    vault as unknown as VaultSession,
    { replica: async () => storage } as unknown as ClientDatabase,
    document,
    () => sessionStorage,
  );

  api.vault.mockImplementation(async (url, body) => {
    if (url.endsWith('/devices/bootstrap')) {
      if (!legacyBootstrap.safeParse(body).success) {
        return Promise.reject(new HttpErrorResponse({ status: 400, error: { error: 'request_invalid' } }));
      }

      commitBootstrap();
    }

    if (url.endsWith('/devices')) {
      return Promise.reject(new HttpErrorResponse({ status: 409, error: { error: 'key_scope_uninitialized' } }));
    }

    return request(url, body);
  });

  const bootstrap = recovery
    .bootstrap(path, context.binding, context.custody, {
      abortSignal: context.signal,
      backupNow: true,
      initialKey: new Uint8Array(32),
    })
    .catch((error: unknown) => error);

  await vi.waitFor(() => expect(recovery.passphrase().split(' ').length).toBe(12), { timeout: 15_000 });

  recovery.wordsSaved.set(true);
  expect(recovery.confirmRecovery()).toBe(true);

  await expect(bootstrap).resolves.toMatchObject({ status: 400, error: { error: 'request_invalid' } });

  expect(api.vault.mock.calls.map(([url]) => url)).toEqual([
    `${path}/devices/request`,
    `${path}/devices/request`,
    `${path}/devices/bootstrap`,
    `${path}/devices`,
  ]);

  expect(commitBootstrap).not.toHaveBeenCalled();
  expect(recovery.status.notice()).not.toContain('ready');
  expect(recovery.passphrase().length).toBe(0);
}, 30_000);

it('reconciles a route-level 404 before backing up with the same primary, even with a fast clock', async () => {
  const { api, vault, path, context, roster } = await fixture(false);
  const request = api.vault.getMockImplementation()!;
  let records: MembershipRecord[] = [];
  let saved: { primary: MembershipRecord; deferred: boolean } | undefined;
  const storage = {
    ...context.storage,
    bootstrapAttempt: async () => saved,
    stageBootstrap: vi.fn(async (_id: string, attempt: NonNullable<typeof saved>) => (saved = attempt)),
    membershipPin: async () => undefined,
    bootstrapPin: async () => saved && { epoch: 1, checkpoint: saved.primary.next },
    advanceMembership: vi.fn(),
  };
  const recovery = new ExampleRecoverySetup(
    api as unknown as DatabaseHttp,
    vault as unknown as VaultSession,
    { replica: async () => storage } as unknown as ClientDatabase,
    document,
    () => sessionStorage,
  );

  api.vault.mockImplementation(async (url, body) => {
    switch (url.slice(path.length)) {
      case '/recovery-deferral':
        return Promise.reject(new HttpErrorResponse({ status: 404, error: { error: 'not_found' } }));
      case '/devices/bootstrap': {
        const posted = body as { primary: MembershipRecord; recovery: MembershipRecord };

        records = [posted.primary, posted.recovery];

        return;
      }
      case '/devices': {
        if (!records.length) {
          return Promise.reject(new HttpErrorResponse({ status: 409, error: { error: 'key_scope_uninitialized' } }));
        }

        const devices = records.flatMap(({ payload: { change } }) =>
          change.kind === 'bootstrap' || change.kind === 'approve'
            ? [
                {
                  id: change.proof.deviceId,
                  ownerId: change.proof.ownerId,
                  ...change.proof.keys,
                  revokedAt: null,
                  ...(change.memberKind === 'recovery' && { recoveryCopyAvailable: true }),
                },
              ]
            : [],
        );

        return { ...roster, devices, epoch: 2, membership: { ...roster.membership, records } };
      }
      default: {
        const raw = await request(url, body);
        const challenge = raw as DeviceChallenge;

        return { ...challenge, expiresAt: '2020-01-01T00:00:00.000Z' };
      }
    }
  });

  const bootstrap = () =>
    recovery.bootstrap(path, context.binding, context.custody, {
      abortSignal: context.signal,
      backupNow: true,
      deferred: true,
      initialKey: new Uint8Array(32),
    });
  const cancelled = expect(bootstrap()).rejects.toMatchObject({ code: 'recovery_setup_expired' });

  await vi.waitFor(() => expect(recovery.passphrase().split(' ')).toHaveLength(12), { timeout: 20_000 });

  const staged = saved;
  const enrollmentKey = `nive:g1:vault-recovery-enrollment:${context.binding.ownerId}:${path}`;

  expect(sessionStorage.getItem(enrollmentKey)).not.toBeNull();
  window.dispatchEvent(new Event('pagehide'));

  await cancelled;

  expect(recovery.passphrase()).toBe('');
  expect(sessionStorage.getItem(enrollmentKey)).toBeNull();
  expect(saved).toBe(staged);
  expect(storage.stageBootstrap).toHaveBeenCalledOnce();

  const result = expect(bootstrap()).resolves.toMatchObject({ registry: { epoch: 2 } });

  await vi.waitFor(() => expect(recovery.passphrase().split(' ')).toHaveLength(12), { timeout: 20_000 });

  recovery.wordsSaved.set(true);
  expect(recovery.confirmRecovery()).toBe(true);

  await result;

  expect(api.vault.mock.calls.map(([url]) => url.slice(path.length))).toEqual([
    '/devices/request',
    '/recovery-deferral',
    '/devices',
    '/devices/request',
    '/recovery-deferral',
    '/devices',
    '/devices/request',
    '/devices/bootstrap',
    '/devices',
  ]);

  expect(storage.stageBootstrap.mock.calls[0][1].primary).toEqual(storage.stageBootstrap.mock.calls[1][1].primary);
  expect(recovery.status.notice()).toBe('Your vault backup is ready to use.');
});
