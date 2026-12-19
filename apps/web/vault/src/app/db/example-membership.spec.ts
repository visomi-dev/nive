import { HttpErrorResponse } from '@angular/common/http';
import {
  membershipRecipient,
  membershipRecordSchema,
  verifyMembershipRecord,
  type DeliveryBinding,
  type DeviceChallenge,
  type MembershipPin,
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

async function fixture(enrolled: boolean, method: WrappingContext['method'] = 'passkey-prf') {
  const runtime = membershipCrypto(crypto);
  const devices = new WebCryptoDevices(crypto);
  const identity = await devices.createIdentity();
  const keys = await devices.publicKeys(identity);
  const target = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID(), objectId: crypto.randomUUID() };
  const path = vaultPrivatePath(target);
  const binding: WrappingContext = {
    key: { ...vaultLocalKey(target), generation: 1 },
    ownerId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    origin: 'https://vault.example.test',
    method,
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

  return { api, vault, target, path, context, peer, head, refresh, roster };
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
  expect(authenticate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ membership: head.pin }));
  expect(api.vault.mock.calls[1][1]).toMatchObject({
    payload: { previous: head.pin.checkpoint, change: { kind: 'approve', proof: peer } },
  });
});

it.each([200, 429])('uses one roster for revoke and rotate when rotation returns %i', async (status) => {
  const { api, vault, path, context, peer, head, refresh } = await fixture(true, 'pin-argon2id');
  const send = api.vault.getMockImplementation()!;

  if (status === 429) {
    api.vault.mockImplementation(async (request, body) => {
      if (request.endsWith('/rotate')) {
        return Promise.reject(new HttpErrorResponse({ status: 429 }));
      }

      return send(request, body);
    });
  }

  const operation = updateVaultMembership(
    api as unknown as DatabaseHttp,
    path,
    context,
    { ids: [peer.deviceId], checkpoint: head.pin.checkpoint },
    refresh,
  );

  if (status === 429) {
    await expect(operation).rejects.toMatchObject({ status: 429 });

    expect(vault.advanceGeneration).not.toHaveBeenCalled();
  } else {
    const registry = await operation;

    expect(registry.key.generation).toBe(2);
    expect(vault.advanceGeneration).toHaveBeenCalledOnce();
  }

  expect(api.vault.mock.calls.map(([request]) => request)).toEqual([
    `${path}/devices`,
    `${path}/devices/revoke`,
    `${path}/devices/rotate`,
  ]);
  const revoked = membershipRecordSchema.parse(api.vault.mock.calls[1][1]);

  expect(api.vault.mock.calls[2][1]).toMatchObject({ payload: { previous: revoked.next } });
});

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

// Enrollment generates a recovery identity and runs 64 MiB Argon2id before exposing the download.
it('enables confirmation after copying and updates recovery enrollment from one verified roster', async () => {
  const { api, vault, path, context, head, refresh } = await fixture(false);
  const recovery = new ExampleRecoverySetup(
    api as unknown as DatabaseHttp,
    vault as unknown as VaultSession,
    {} as ClientDatabase,
  );

  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL = vi.fn(recoveryAssetUrl);
      static override revokeObjectURL = vi.fn();
    },
  );

  try {
    const issue = recovery.enroll(path, context);

    await vi.waitFor(() => expect(recovery.recoveryDownload()).toBe('blob:synthetic-recovery-key'), {
      timeout: 15_000,
    });

    expect(recovery.recoverySaved()).toBe(false);

    const write = deferredWrite();
    const writeText = vi.fn(() => write.promise);
    const copying = recovery.copyRecoveryKey({ writeText });

    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/^# Nive recovery key\n/));
    expect(recovery.recoverySaved()).toBe(false);

    write.resolve();

    await copying;

    expect(recovery.recoverySaved()).toBe(true);
    expect(recovery.copyStatus()).toBe('copied');

    recovery.confirmRecovery();

    const committed = await issue;
    const applied = await refresh(committed);

    expect(applied.verified.head.pin.epoch).toBe(head.pin.epoch + 1);
    expect(applied.registry.devices).toHaveLength(2);
    expect(applied.verified.head.members.get(applied.registry.devices[1].id)?.memberKind).toBe('recovery');
    expect(recovery.recoverySaved()).toBe(false);
    expect(recovery.copyStatus()).toBeNull();
    expect(recovery.recoveryDownload()).toBe('');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-recovery-key');
    expect(api.vault.mock.calls.map(([request]) => request)).toEqual([
      `${path}/devices`,
      `${path}/devices/request`,
      `${path}/devices/approve`,
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
}, 30_000);

it('keeps confirmation disabled after a clipboard failure and ignores a copy completed after cancellation', async () => {
  const { api, vault, path, context } = await fixture(false);
  const recovery = new ExampleRecoverySetup(
    api as unknown as DatabaseHttp,
    vault as unknown as VaultSession,
    {} as ClientDatabase,
  );
  const lifetime = new AbortController();
  const issue = recovery.enroll(path, { ...context, signal: lifetime.signal });
  const cancelled = expect(issue).rejects.toMatchObject({ code: 'cancelled' });

  try {
    await vi.waitFor(() => expect(Boolean(recovery.recoveryDownload())).toBe(true), { timeout: 15_000 });

    const failing = { writeText: vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError')) };

    await recovery.copyRecoveryKey(failing);

    expect(recovery.copyStatus()).toBe('failed');
    expect(recovery.recoverySaved()).toBe(false);
    expect(Boolean(recovery.recoveryDownload())).toBe(true);

    const write = deferredWrite();
    const late = recovery.copyRecoveryKey({ writeText: () => write.promise });

    lifetime.abort();

    await cancelled;

    write.resolve();

    await late;

    expect(recovery.recoveryDownload()).toBe('');
    expect(recovery.recoverySaved()).toBe(false);
    expect(recovery.copyStatus()).toBeNull();
  } finally {
    lifetime.abort();

    await cancelled;
  }
}, 30_000);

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

const recoveryAssetUrl = () => 'blob:synthetic-recovery-key';

function deferredWrite() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}
