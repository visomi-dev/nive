import { expect, vi } from 'vitest';
import {
  deviceChallengeSchema,
  keyDomainId,
  membershipChange,
  vaultUnitId,
  VaultError,
  verifyMembershipRecord,
  type DeviceChallenge,
  type DeviceDelivery,
  type MembershipRecord,
  type WrappedKey,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  encodeBytes,
  membershipCrypto,
  provisionDeviceIdentity,
  WebCryptoCipher,
  WebCryptoDevices,
  writeRecoveryCopy,
  type DeviceIdentity,
  type PendingWrite,
} from '@visomi-stack/web-frontend-db';
import type { IndexedDbReplicaStorage, IndexedDbVaultStorage } from '@visomi-stack/web-frontend-db/storage';

import { proofRecipient } from './example-vault-recovery';
import { vaultLocalKey } from './vault-contracts';
import { preflightVaultPin, type DeviceDraftConsent } from './vault-pin-recovery';

export const newPin = () => new TextEncoder().encode('654321');
export const target = {
  product: 'synthetic-example' as const,
  tenantId: crypto.randomUUID(),
  scopeId: crypto.randomUUID(),
  objectId: crypto.randomUUID(),
};
export const binding: WrappingContext = {
  key: { ...vaultLocalKey(target), generation: 2 },
  ownerId: crypto.randomUUID(),
  deviceId: crypto.randomUUID(),
  origin: 'https://synthetic.example.test',
  method: 'passkey-prf',
  use: 'personal',
  methodId: 'AQ',
};

const devices = new WebCryptoDevices(crypto);
const verifier = membershipCrypto(crypto);

export const cipher = new WebCryptoCipher(crypto);
export const randomCheckpoint = () => encodeBytes(crypto.getRandomValues(new Uint8Array(32)));

function challenge(deviceId: string, keys: DeviceChallenge['keys'], key = binding.key): DeviceChallenge {
  return deviceChallengeSchema.parse({
    format: 'visomi.device-enrollment',
    version: 1,
    ownerId: binding.ownerId,
    deviceId,
    keys,
    key,
    challenge: randomCheckpoint(),
    requestId: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
}

async function proof(identity: DeviceIdentity, deviceId: string, key = binding.key) {
  const keys = await devices.publicKeys(identity);

  return devices.prove(identity, challenge(deviceId, keys, key));
}

export async function setup() {
  const signer = await devices.createIdentity();
  const key = { ...binding.key, generation: 1 };
  const firstProof = await proof(signer, binding.deviceId, key);
  const genesis = await devices.signMembership(signer, {
    key,
    ownerId: binding.ownerId,
    epoch: 1,
    previous: null,
    signer: binding.deviceId,
    change: { kind: 'bootstrap', proof: firstProof, memberKind: 'device' },
  });
  const first = await verifyMembershipRecord(verifier, genesis);
  const raw = new Uint8Array(32).fill(14);
  const historyKey = new Uint8Array(32).fill(15);
  const firstRecipient = await proofRecipient(devices, firstProof);
  const rotatedDelivery = await devices.seal(raw, { ...firstRecipient, key: binding.key });
  const rotation = await devices.signMembership(
    signer,
    membershipChange(binding, first, {
      kind: 'rotate',
      deliveries: [rotatedDelivery],
    }),
    first,
  );
  const rotated = await verifyMembershipRecord(verifier, rotation, first);
  const old = await cipher.wrap(new Uint8Array(32).fill(6), raw, binding);
  const pending = { protocol: 2, writes: [{ envelope: { context: { key } } }] } as PendingWrite;
  let material: Uint8Array<ArrayBuffer> | undefined;
  const recovery = await provisionDeviceIdentity(crypto, async (bytes) => {
    material = Uint8Array.from(bytes);
  });
  const recoveryProof = await proof(recovery, crypto.randomUUID());
  const recipient = await proofRecipient(devices, recoveryProof);
  const delivery = await devices.seal(raw, recipient);
  const historic = await devices.seal(historyKey, { ...recipient, key });

  async function copy(history?: DeviceDelivery[]) {
    const record = await devices.signMembership(
      signer,
      membershipChange(binding, rotated, {
        kind: 'approve',
        memberKind: 'recovery',
        proof: recoveryProof,
        delivery,
        history,
      }),
      rotated,
    );
    const saved = await writeRecoveryCopy(
      {
        origin: binding.origin,
        recipient,
        signer: { deviceId: binding.deviceId, signing: firstProof.keys.signing },
        membership: { checkpoint: record.next, epoch: record.payload.epoch },
      },
      material!,
    );

    return { saved, records: [genesis, rotation, record] };
  }

  try {
    const normal = await copy([historic]);
    const missing = await copy();
    const tampered = await copy([{ ...historic, ciphertext: delivery.ciphertext }]);

    return { signer, normal, missing, tampered, old, pending, raw, historyKey };
  } finally {
    material?.fill(0);
  }
}

export async function environment(
  fixture: Awaited<ReturnType<typeof setup>>,
  variant: 'normal' | 'missing' | 'tampered',
) {
  const { records: initial, saved } = fixture[variant];
  const first = await verifyMembershipRecord(verifier, initial[0]);
  let head = first;

  for (const record of initial.slice(1)) {
    const verified = await verifyMembershipRecord(verifier, record, head);

    head = verified;
  }

  const records = [...initial];
  const state = {
    pin: head.pin,
    draft: false,
    reviewCopy: false,
    draftRevision: 1,
    draftAfterApproval: false,
    history: [1],
    fail: undefined as 'request' | 'response' | undefined,
  };

  type Stage = NonNullable<Awaited<ReturnType<IndexedDbVaultStorage['pinReplacement']>>>;
  let stage: Stage | undefined;
  let active = fixture.old;
  const keys = new Map<string, WrappedKey>();
  const units = new Map();
  const getKey = vi.fn(async (id: string) => keys.get(id));
  const putKey = vi.fn(async (id: string, envelope: WrappedKey) => {
    keys.set(id, envelope);
  });
  const putUnit = vi.fn(async (id: string, _revision: number, envelope: unknown) => {
    units.set(id, envelope);
  });
  const reserveEncryption = vi.fn(async () => undefined);
  const stagePinReplacement = vi.fn<IndexedDbVaultStorage['stagePinReplacement']>(
    async ({ previous, recipient, recoveryDeviceId, expected, custody }) => {
      if (stage !== expected || previous !== active) {
        throw new VaultError('revision-conflict');
      }

      const replacement = {
        retirements: stage?.retirements ?? [],
        status: 'staged',
        previous: previous.context,
        previousSalt: previous.salt,
        recipient,
        recoveryDeviceId,
      } as const;
      const { wrapper, identity } = custody;

      keys.set(keyDomainId(binding.ownerId, wrapper.context.key), wrapper);
      units.set(vaultUnitId(binding.ownerId, identity.context), identity);
      stage = replacement;

      return replacement;
    },
  );
  const markPinApproval = vi.fn<IndexedDbVaultStorage['markPinApproval']>(
    async ({ stage: expected, approvalEpoch }) => {
      if (stage !== expected) {
        throw new VaultError('revision-conflict');
      }

      stage = { ...expected, approvalEpoch };
    },
  );
  const commitPinReplacement = vi.fn<IndexedDbVaultStorage['commitPinReplacement']>(async (options) => {
    await options.validatePending?.();

    active = options.wrappers.at(-1)!;
    const committed = {
      status: 'committed',
      retirements: [{ deviceId: options.previous.context.deviceId }],
      recipient: options.recipient,
      draft: options.draft,
    } as const;

    stage = { ...committed, retirements: [...committed.retirements] };

    return stage;
  });
  const vault = {
    getLatestKey: async (ownerId: string, key: ReturnType<typeof vaultLocalKey>) =>
      keyDomainId(ownerId, { ...key, generation: 2 }) === keyDomainId(binding.ownerId, binding.key)
        ? active
        : undefined,
    pinReplacement: vi.fn(async () => stage),
    stagePinReplacement,
    markPinApproval,
    commitPinReplacement,
    getKey,
    putKey,
    getUnit: async (id: string) => units.get(id),
    putUnit,
    reserveEncryption,
  } as unknown as IndexedDbVaultStorage;
  const advanceMembership = vi.fn();
  const pending = vi.fn(async () => fixture.pending);
  const removeLocalDrafts = vi.fn(async () => {
    state.reviewCopy = false;
  });
  const replica = {
    pending,
    pin: async () => ({ cursor: 0, checkpoint: null, generation: 2, epoch: 3 }),
    membershipPin: async () => state.pin,
    removeLocalDrafts,
    localDraft: async (key: string) => {
      const envelope = fixture.pending.writes[0].envelope;

      if (key.includes('kept-change-v1')) {
        return state.reviewCopy ? envelope : undefined;
      }

      return state.draft ? { ...envelope, context: { ...envelope.context, revision: state.draftRevision } } : undefined;
    },
    advanceMembership,
  } as unknown as IndexedDbReplicaStorage;
  const roster = () => ({
    epoch: head.pin.epoch,
    membership: { ownerId: binding.ownerId, records: [...records] },
    phase: 'ready' as const,
    key: binding.key,
    history: state.history,
    devices: [...head.members].map(([id, { challenge: member }]) => ({
      id,
      ownerId: member.ownerId,
      ...member.keys,
      revokedAt: null,
    })),
  });
  const append = async (record: MembershipRecord) => {
    const verified = await verifyMembershipRecord(verifier, record, head);

    head = verified;
    records.push(record);
  };
  const api = {
    vault: vi.fn(async (path: string, body?: unknown) => {
      if (path.endsWith('/recovery-copies')) {
        return { copies: [saved.copy] };
      }

      if (path.endsWith('/devices/request')) {
        if (state.fail === 'request') {
          throw new VaultError('unavailable');
        }

        const { deviceId, keys: requested } = body as Pick<DeviceChallenge, 'deviceId' | 'keys'>;

        return challenge(deviceId, requested);
      }

      if (path.endsWith('/devices/approve')) {
        await append(body as MembershipRecord);

        if (state.draftAfterApproval) {
          state.draft = true;
        }

        if (state.fail === 'response') {
          throw new VaultError('unavailable');
        }

        return {};
      }

      return roster();
    }),
  };
  const signal = new AbortController();
  const start = (
    words = saved.passphrase,
    overrides: { ownerId?: string; target?: typeof target } = {},
    consent?: DeviceDraftConsent,
  ) =>
    preflightVaultPin({ api, vault, replica, ...binding, target, signal: signal.signal, ...overrides }, words, consent);
  const ready = async (words?: string) => {
    const result = await start(words);

    if (result.status !== 'ready') {
      throw new Error(`Expected ready, got ${result.status}`);
    }

    return result;
  };
  const expectReadOnly = () => {
    for (const write of [
      stagePinReplacement,
      markPinApproval,
      commitPinReplacement,
      putKey,
      putUnit,
      reserveEncryption,
      advanceMembership,
    ]) {
      expect(write).not.toHaveBeenCalled();
    }

    expect(api.vault.mock.calls.every(([path]) => !/devices\/(request|approve)$/.test(path))).toBe(true);
  };
  const fillRoster = async () => {
    const proofKeys = await devices.publicKeys(fixture.signer);

    while (head.members.size < 64) {
      const newcomer = await devices.prove(fixture.signer, challenge(crypto.randomUUID(), proofKeys));
      const recipient = await proofRecipient(devices, newcomer);
      const delivery = await devices.seal(fixture.raw, recipient);

      const record = await devices.signMembership(
        fixture.signer,
        membershipChange(binding, head, {
          kind: 'approve',
          memberKind: 'device',
          proof: newcomer,
          delivery,
        }),
        head,
      );

      await append(record);
    }
  };

  return {
    api,
    vault,
    state,
    signal,
    start,
    ready,
    expectReadOnly,
    fillRoster,
    stagePinReplacement,
    commitPinReplacement,
    removeLocalDrafts,
    replica,
    advanceMembership,
    pending,
    getKey,
    replaceLocal: (wrapper: WrappedKey) => (active = wrapper),
    setReceipt: (value: Stage) => (stage = value),
  };
}
