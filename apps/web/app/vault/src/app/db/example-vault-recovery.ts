import {
  deviceChallengeSchema,
  keyDomainId,
  VaultError,
  type DeviceProof,
  type MembershipHead,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  WebCryptoDevices,
  encodeBytes,
  provisionDeviceIdentity,
  restoreDeviceIdentity,
  type DeviceCustody,
} from '@visomi-stack/web-frontend-db';
import { readRecoveryText, writeRecoveryText } from '@visomi-stack/web-frontend-db';

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import {
  deliverScopeHistory,
  membershipChange,
  verifiedGrants,
  type VaultRoster,
  type VerifiedMembership,
} from './example-membership';

export async function proofRecipient(devices: WebCryptoDevices, proof: DeviceProof) {
  const fingerprint = await devices.fingerprint(proof);

  return deliveryRecipient(proof, fingerprint);
}

export function deliveryRecipient(proof: DeviceProof, fingerprint: string) {
  return {
    key: proof.key,
    ownerId: proof.ownerId,
    deviceId: proof.deviceId,
    requestId: proof.requestId,
    challenge: proof.challenge,
    fingerprint,
    encryption: proof.keys.encryption,
  };
}

export async function prepareCheckpointRecovery(
  api: DatabaseHttp,
  path: string,
  vault: VaultSession,
  {
    binding,
    custody,
    head,
    signal,
    initialKey,
    pin,
    generations = [],
  }: {
    binding: WrappingContext;
    custody: DeviceCustody;
    head: MembershipHead;
    signal: AbortSignal;
    initialKey?: Uint8Array;
    pin?: Uint8Array;
    generations?: readonly number[];
  },
) {
  const { proof, recipient, delivery, signer, material, length } = await prepareIdentity(api, path, vault, {
    binding,
    custody,
    signal,
    initialKey,
    pin,
  });
  const history = await deliverScopeHistory(vault, binding, recipient, generations);
  const payload = membershipChange(binding, head, {
    kind: 'approve',
    memberKind: 'recovery',
    proof,
    delivery,
    ...(history.length ? { history } : {}),
  });
  const record = await custody.signMembership(payload, head);

  signal.throwIfAborted();

  const recovery = await writeRecoveryText(binding.origin, recipient, signer, {
    material,
    length,
    pin: {
      epoch: payload.epoch,
      checkpoint: record.next,
    },
  });

  return { ...recovery, record, expiresAt: proof.expiresAt };
}

async function prepareIdentity(
  api: DatabaseHttp,
  path: string,
  vault: VaultSession,
  {
    binding,
    custody,
    signal,
    initialKey,
    pin,
  }: {
    binding: WrappingContext;
    custody: DeviceCustody;
    signal: AbortSignal;
    initialKey?: Uint8Array;
    pin?: Uint8Array;
  },
) {
  const devices = new WebCryptoDevices(crypto);
  let material = '';
  let length = 0;
  const identity = await provisionDeviceIdentity(crypto, async (bytes) => {
    material = encodeBytes(bytes);
    length = bytes.length;
  });
  const keys = await devices.publicKeys(identity);
  const deviceId = crypto.randomUUID();
  const raw = await api.vault(`${path}/devices/request`, { deviceId, keys }, signal);
  const challenge = deviceChallengeSchema.parse(raw);

  if (
    challenge.ownerId !== binding.ownerId ||
    challenge.deviceId !== deviceId ||
    keyDomainId(binding.ownerId, challenge.key) !== keyDomainId(binding.ownerId, binding.key)
  ) {
    throw new VaultError('corrupt');
  }

  const proof = await devices.prove(identity, challenge);
  const recipient = await proofRecipient(devices, proof);
  const delivery = await (initialKey ? devices.seal(initialKey, recipient) : vault.deliver(binding, recipient, pin));
  const creator = await custody.publicKeys();
  const signer = { deviceId: binding.deviceId, signing: creator.signing };

  signal.throwIfAborted();

  return { proof, recipient, delivery, signer, material, length };
}

/** The saved key pins both the recipient challenge and the original approver independently of the cloud roster. */
export async function readRecovery(
  input: File | string,
  key: Parameters<typeof readRecoveryText>[1],
  ownerId: string,
  origin: string,
  passphrase?: string,
) {
  const file = typeof input === 'string' ? new File([input], 'recovery.txt', { type: 'text/plain' }) : input;
  const { bytes, signer, recipient, pin, legacy } = await readRecoveryText(file, key, ownerId, origin, passphrase);

  try {
    const identity = await restoreDeviceIdentity(crypto, bytes);

    return { identity, recipient, signer, pin, legacy };
  } finally {
    bytes.fill(0);
  }
}

export function requireRecoveryGeneration(
  authority: Awaited<ReturnType<typeof readRecovery>>,
  registry: Pick<VaultRoster, 'key'>,
): void {
  if (authority.recipient.key.generation > registry.key.generation) {
    throw new VaultError('recovery-required');
  }
}

export async function recoverCheckpointApproval(
  api: DatabaseHttp,
  path: string,
  recovery: Awaited<ReturnType<typeof readRecovery>>,
  proof: DeviceProof,
  {
    membership,
    enrolled,
    signal,
    generations,
  }: { membership: VerifiedMembership; enrolled: boolean; signal: AbortSignal; generations: readonly number[] },
) {
  const devices = new WebCryptoDevices(crypto);
  const { head } = membership;
  const id = recovery.recipient.deviceId;
  const recoveryMember = head.members.get(id);
  const { signing, encryption } = await devices.publicKeys(recovery.identity);

  if (
    recoveryMember?.memberKind !== 'recovery' ||
    recoveryMember.challenge.keys.signing !== signing ||
    recoveryMember.challenge.keys.encryption !== encryption
  ) {
    throw new VaultError('recovery-required');
  }

  if (!enrolled) {
    const recipient = await proofRecipient(devices, proof);
    const grants = verifiedGrants(membership, id);
    const history = [];
    let delivery;

    for (const generation of [...generations, head.key.generation]) {
      const grant = grants.get(generation);

      if (!grant) {
        throw new VaultError('recovery-required');
      }

      const raw = await devices.open(recovery.identity.encryption.privateKey, grant.binding, grant);

      let sealed;

      try {
        const wrapped = await devices.seal(raw, { ...recipient, key: { ...recipient.key, generation } });

        sealed = wrapped;
      } finally {
        raw.fill(0);
      }

      if (generation === head.key.generation) {
        delivery = sealed;
      } else {
        history.push(sealed);
      }
    }

    if (!delivery) {
      throw new VaultError('recovery-required');
    }

    const payload = {
      ownerId: head.ownerId,
      signer: id,
      key: head.key,
      epoch: head.pin.epoch + 1,
      previous: head.pin.checkpoint,
      change: {
        kind: 'approve' as const,
        memberKind: 'device' as const,
        proof,
        delivery,
        ...(history.length ? { history } : {}),
      },
    };
    const record = await devices.signMembership(recovery.identity, payload, head);

    await api.vault(`${path}/devices/approve`, record, signal);
  }

  return { deviceId: id, signing, membership: head.pin };
}
