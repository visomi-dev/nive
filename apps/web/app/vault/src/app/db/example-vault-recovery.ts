import { HttpErrorResponse } from '@angular/common/http';
import {
  deviceChallengeSchema,
  deviceDeliveryLabel,
  keyDomainId,
  recoveryCopiesSchema,
  VaultError,
  type DeviceProof,
  type MembershipHead,
  type WrappingContext,
} from '@visomi-stack/shared-db';
import {
  PinUnlock,
  WebCryptoDevices,
  provisionDeviceIdentity,
  restoreDeviceIdentity,
  type DeviceCustody,
} from '@visomi-stack/web-frontend-db';
import { readRecoveryCopy, readRecoveryText, writeRecoveryCopy } from '@visomi-stack/web-frontend-db';

import { rejectedByVaultLimiter } from '../shared/db/vault-retry';
import type { DatabaseHttp } from '../shared/db/http';
import type { VaultSession } from '../shared/vault/vault-session';

import {
  deliverScopeHistory,
  membershipChange,
  verifiedGrants,
  verifiedSigningKey,
  type VaultRoster,
  type VerifiedMembership,
} from './example-membership';

export function hasOwnerRecoveryCopy(registry: VaultRoster, ownerId: string): boolean {
  return registry.devices.some(
    (device) =>
      device.ownerId === ownerId && device.recoveryCopyAvailable && !device.revokedAt && !device.removalRequested,
  );
}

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
    words,
    household,
  }: {
    binding: WrappingContext;
    custody: DeviceCustody;
    head: MembershipHead;
    signal: AbortSignal;
    initialKey?: Uint8Array;
    pin?: Uint8Array;
    generations?: readonly number[];
    words?: string;
    household?: boolean;
  },
) {
  let material: Uint8Array<ArrayBuffer> | undefined;

  try {
    const identity = await provisionDeviceIdentity(crypto, async (bytes) => {
      material = Uint8Array.from(bytes);
    });
    const { proof, recipient, delivery, signer, deadline } = await prepareIdentity(api, path, vault, identity, {
      binding,
      custody,
      signal,
      initialKey,
      pin,
      household,
    });
    const history = await deliverScopeHistory(
      vault,
      binding,
      recipient,
      generations,
      pin ? new PinUnlock(async () => Uint8Array.from(pin)) : undefined,
    );
    const payload = membershipChange(binding, head, {
      kind: 'approve',
      memberKind: 'recovery',
      proof,
      delivery,
      ...(history.length ? { history } : {}),
    });
    const record = await custody.signMembership(payload, head);

    signal.throwIfAborted();

    if (!material) {
      throw new VaultError('corrupt');
    }

    const recovery = await writeRecoveryCopy(
      { origin: binding.origin, recipient, signer, membership: { epoch: payload.epoch, checkpoint: record.next } },
      material,
      words,
    );

    return { ...recovery, record, deadline };
  } finally {
    material?.fill(0);
  }
}

async function prepareIdentity(
  api: DatabaseHttp,
  path: string,
  vault: VaultSession,
  identity: Awaited<ReturnType<typeof provisionDeviceIdentity>>,
  {
    binding,
    custody,
    signal,
    initialKey,
    pin,
    household,
  }: {
    binding: WrappingContext;
    custody: DeviceCustody;
    signal: AbortSignal;
    initialKey?: Uint8Array;
    pin?: Uint8Array;
    household?: boolean;
  },
) {
  const devices = new WebCryptoDevices(crypto);
  const keys = await devices.publicKeys(identity);
  const deviceId = crypto.randomUUID();
  // Enrollment challenges are issued for five minutes. Use the monotonic clock from request start.
  const deadline = performance.now() + 300_000;
  const raw = await api
    .vault(`${path}/devices/request`, { deviceId, keys, ...(household && { recovery: true }) }, signal, 'POST', {
      waitIfLimited: true,
    })
    .catch((error: unknown) => {
      // A base API rejects the new request before issuing a challenge.
      if (household && error instanceof HttpErrorResponse && error.error?.error === 'request_invalid') {
        throw Object.assign(new Error(), { code: 'vault_reload' });
      }

      throw error;
    });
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

  return { proof, recipient, delivery, signer, deadline };
}

export class UnsupportedRecoveryFile extends Error {
  constructor(readonly format: 'visomi' | 'v2' | 'json') {
    super('unsupported-recovery-file');
  }
}

export async function requireSupportedRecoveryFile(input: File | string): Promise<void> {
  const source = typeof input === 'string' ? Promise.resolve(input.slice(0, 20_000)) : input.slice(0, 20_000).text();
  const text = await source;
  const prefix = text.trimStart();

  if (prefix.split(/\r?\n/, 1)[0] === '# Visomi Vault recovery key') {
    throw new UnsupportedRecoveryFile('visomi');
  }

  if (prefix.startsWith('{')) {
    throw new UnsupportedRecoveryFile('json');
  }

  if (/^Format: visomi\.vault-recovery\.v2\r?$/m.test(prefix)) {
    throw new UnsupportedRecoveryFile('v2');
  }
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
  const { bytes, signer, recipient, pin } = await readRecoveryText(file, key, ownerId, origin, passphrase);

  try {
    const identity = await restoreDeviceIdentity(crypto, bytes);

    return { identity, recipient, signer, pin };
  } finally {
    bytes.fill(0);
  }
}

export class RecoveryWordsRejected extends Error {}

export class RecoveryCopiesMissing extends Error {}

export class RecoveryCopiesRateLimited extends Error {}

export async function readRecoveryWords(
  api: Pick<DatabaseHttp, 'vault'>,
  path: string,
  context: Parameters<typeof readRecoveryCopy>[1] & { preferredRecoveryDeviceId?: string },
  words: string,
  signal: AbortSignal,
) {
  const raw = await api
    .vault(`${path}/recovery-copies`, {}, signal, 'POST', { waitIfLimited: true })
    .catch((error: unknown) => {
      if (error instanceof HttpErrorResponse && error.status === 429 && !rejectedByVaultLimiter(error)) {
        throw new RecoveryCopiesRateLimited();
      }

      throw error;
    });
  const parsed = recoveryCopiesSchema.safeParse(raw);

  if (!parsed.success) {
    throw new RecoveryWordsRejected();
  }

  if (!parsed.data.copies.length) {
    throw new RecoveryCopiesMissing();
  }

  const preferred = context.preferredRecoveryDeviceId;
  const copies = parsed.data.copies.sort(
    (a, b) =>
      Number(b.recipient.deviceId === preferred) - Number(a.recipient.deviceId === preferred) ||
      b.membership.epoch - a.membership.epoch,
  );

  for (const copy of copies) {
    signal.throwIfAborted();

    const recovered = await readRecoveryCopy(copy, context, words).catch(() => undefined);

    if (recovered) {
      const { bytes, ...binding } = recovered;

      try {
        signal.throwIfAborted();

        const identity = await restoreDeviceIdentity(crypto, bytes);

        return { ...binding, identity };
      } finally {
        bytes.fill(0);
      }
    }
  }

  throw new RecoveryWordsRejected();
}

export function requireRecoveryGeneration(
  authority: Awaited<ReturnType<typeof readRecovery>>,
  registry: Pick<VaultRoster, 'key'>,
): void {
  if (authority.recipient.key.generation > registry.key.generation) {
    throw new VaultError('recovery-required');
  }
}

function requirePinnedApproval(
  membership: VerifiedMembership,
  { pin, recipient, signer }: Pick<Awaited<ReturnType<typeof readRecovery>>, 'pin' | 'recipient' | 'signer'>,
): void {
  const approval = membership.records.find(
    ({ next, payload }) => next === pin.checkpoint && payload.epoch === pin.epoch,
  )?.payload;

  if (
    approval?.change.kind !== 'approve' ||
    approval.change.memberKind !== 'recovery' ||
    approval.signer !== signer.deviceId ||
    verifiedSigningKey(membership, approval.signer) !== signer.signing ||
    deviceDeliveryLabel(approval.change.delivery.binding) !== deviceDeliveryLabel(recipient)
  ) {
    throw new VaultError('recovery-required');
  }
}

export async function verifyRecoveryIdentity(
  membership: VerifiedMembership,
  recovery: Awaited<ReturnType<typeof readRecovery>>,
) {
  requirePinnedApproval(membership, recovery);

  const member = membership.head.members.get(recovery.recipient.deviceId);
  const keys = await new WebCryptoDevices(crypto).publicKeys(recovery.identity);

  if (
    member?.memberKind !== 'recovery' ||
    member.challenge.keys.signing !== keys.signing ||
    member.challenge.keys.encryption !== keys.encryption
  ) {
    throw new VaultError('recovery-required');
  }

  return keys.signing;
}

export async function recoverCheckpointApproval(
  api: Pick<DatabaseHttp, 'vault'>,
  path: string,
  recovery: Awaited<ReturnType<typeof readRecovery>>,
  proof: DeviceProof,
  {
    membership,
    enrolled,
    signal,
    generations,
    beforeSubmit,
  }: {
    membership: VerifiedMembership;
    enrolled: boolean;
    signal: AbortSignal;
    generations: readonly number[];
    beforeSubmit?: (epoch: number) => Promise<void>;
  },
) {
  const devices = new WebCryptoDevices(crypto);
  const { head } = membership;
  const id = recovery.recipient.deviceId;
  const signing = await verifyRecoveryIdentity(membership, recovery);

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

    if (beforeSubmit) {
      await beforeSubmit(payload.epoch);

      signal.throwIfAborted();
    }

    await api.vault(`${path}/devices/approve`, record, signal, 'POST', { waitIfLimited: true });
  }

  return { deviceId: id, signing, membership: head.pin };
}
