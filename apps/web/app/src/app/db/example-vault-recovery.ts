import {
  approvedDeliverySchema,
  deviceChallengeSchema,
  keyDomainId,
  VaultError,
  type DeviceProof,
  type KeyDomain,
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

import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import { readRecoveryText, writeRecoveryText } from './example-recovery-text';
import {
  deliverScopeHistory,
  membershipChange,
  verifiedGrants,
  type ExampleRoster,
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

export async function approvalAction(crypto: Crypto, key: KeyDomain, deviceId: string, epoch: number, body: unknown) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body)));

  return {
    key,
    deviceId,
    epoch,
    action: 'approve' as const,
    operationId: crypto.randomUUID(),
    bodyHash: encodeBytes(new Uint8Array(digest)),
  };
}

/** Only the public proof, encrypted delivery and signed approval may cross the network. */
export async function prepareRecovery(
  api: DatabaseHttp,
  path: string,
  vault: VaultSession,
  {
    binding,
    custody,
    epoch,
    signal,
    initialKey,
    pin,
  }: {
    binding: WrappingContext;
    custody: DeviceCustody;
    epoch: number;
    signal: AbortSignal;
    initialKey?: Uint8Array;
    pin?: Uint8Array;
  },
) {
  const { proof, recipient, delivery, signer, material, length } = await prepareIdentity(api, path, vault, {
    binding,
    custody,
    signal,
    initialKey,
    pin,
  });
  const body = { proof, delivery };
  const action = await approvalAction(crypto, binding.key, binding.deviceId, epoch, body);
  const authorization = await custody.sign(action);

  signal.throwIfAborted();
  const file = writeRecoveryText(binding.origin, recipient, signer, { material, length });

  return { file, approval: { ...body, authorization } };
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
  const file = writeRecoveryText(binding.origin, recipient, signer, {
    material,
    length,
    pin: {
      epoch: payload.epoch,
      checkpoint: record.next,
    },
  });

  return { file, record, expiresAt: proof.expiresAt };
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

/** The saved file pins both the recipient challenge and the original approver independently of the cloud roster. */
export async function readRecovery(
  file: File,
  key: Parameters<typeof readRecoveryText>[1],
  ownerId: string,
  origin: string,
) {
  const { bytes, signer, recipient, pin } = await readRecoveryText(file, key, ownerId, origin);

  try {
    const identity = await restoreDeviceIdentity(crypto, bytes);

    return { identity, recipient, signer, pin };
  } finally {
    bytes.fill(0);
  }
}

export function requireRecoveryGeneration(
  authority: Awaited<ReturnType<typeof readRecovery>>,
  registry: Pick<ExampleRoster, 'key' | 'membership'>,
): void {
  if (authority.recipient.key.generation > registry.key.generation) {
    throw new VaultError('recovery-required');
  }

  const missingRequiredCheckpoint = !authority.pin && (Boolean(registry.membership) || registry.key.generation !== 1);

  if (missingRequiredCheckpoint) {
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

export async function recoverApproval(
  api: DatabaseHttp,
  path: string,
  recovery: Awaited<ReturnType<typeof readRecovery>>,
  proof: DeviceProof,
  { epoch, enrolled, signal }: { epoch: number; enrolled: boolean; signal: AbortSignal },
) {
  const devices = new WebCryptoDevices(crypto);
  const publicKeys = await devices.publicKeys(recovery.identity);
  const signer = { deviceId: recovery.recipient.deviceId, signing: publicKeys.signing };

  // A lost approval response may leave a complete delivery. Installation still checks its signature against the file.
  if (enrolled) {
    return signer;
  }

  const raw = await api.vault(`${path}/devices/${recovery.recipient.deviceId}/delivery`, undefined, signal);
  const envelope = approvedDeliverySchema.parse(raw);
  const key = await devices.accept(
    recovery.identity.encryption.privateKey,
    recovery.recipient,
    envelope,
    recovery.signer,
  );

  try {
    const recipient = await proofRecipient(devices, proof);
    const delivery = await devices.seal(key, recipient);
    const body = { proof, delivery };
    const action = await approvalAction(crypto, proof.key, recovery.recipient.deviceId, epoch, body);
    const authorization = await devices.signAction(recovery.identity, action);

    await api.vault(`${path}/devices/approve`, { ...body, authorization }, signal);

    return signer;
  } finally {
    key.fill(0);
  }
}
