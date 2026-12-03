import { z } from 'zod';

import { encodedBytes, keyDomainSchema, protocolIdSchema, scopeTuple, type KeyDomain } from './crypto-contract';
import {
  deviceChallengeSchema,
  deviceDeliveryLabel,
  deviceDeliverySchema,
  deviceHistorySchema,
  deviceProofMessage,
  deviceProofSchema,
  devicePublicKeysSchema,
  type DeviceChallenge,
  type DeviceProof,
  type DeviceDelivery,
} from './device-contract';
import { keyDomainId, VaultError } from './vault-contract';

const checkpointSchema = encodedBytes(32);
const epochSchema = z.number().int().min(1).max(2_147_483_647);
const memberKindSchema = z.enum(['device', 'recovery']);
const changeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bootstrap'), proof: deviceProofSchema, memberKind: z.literal('device') }),
  z.strictObject({
    kind: z.literal('upgrade'),
    requiresRotation: z.boolean(),
    members: z
      .array(z.strictObject({ challenge: deviceChallengeSchema, memberKind: memberKindSchema }))
      .min(1)
      .max(64),
  }),
  z.strictObject({
    kind: z.literal('approve'),
    proof: deviceProofSchema,
    memberKind: memberKindSchema,
    delivery: deviceDeliverySchema,
    history: deviceHistorySchema.optional(),
  }),
  z.strictObject({ kind: z.literal('revoke'), deviceIds: z.array(protocolIdSchema).min(1).max(64) }),
  z.strictObject({ kind: z.literal('rotate'), deliveries: z.array(deviceDeliverySchema).min(1).max(64) }),
]);

export const membershipPayloadSchema = z.strictObject({
  ownerId: protocolIdSchema,
  key: keyDomainSchema,
  epoch: epochSchema,
  signer: protocolIdSchema,
  previous: checkpointSchema.nullable(),
  change: changeSchema,
});
export const membershipRecordSchema = z.strictObject({
  version: z.literal(2),
  payload: membershipPayloadSchema,
  signature: encodedBytes(64),
  next: checkpointSchema,
});
export const membershipPinSchema = z.strictObject({ epoch: epochSchema, checkpoint: checkpointSchema });
export const membershipRevocationReceiptSchema = membershipPinSchema.extend({
  generation: epochSchema,
  phase: z.literal('rotating'),
  removalRequested: z.array(protocolIdSchema).max(64),
});
export const membershipLogSchema = z.strictObject({
  ownerId: protocolIdSchema,
  records: z.array(membershipRecordSchema).min(1),
});
export const membershipRosterEntrySchema = devicePublicKeysSchema.extend({
  id: protocolIdSchema,
  ownerId: protocolIdSchema,
});

export type MembershipPayload = z.infer<typeof membershipPayloadSchema>;
export type MembershipRecord = z.infer<typeof membershipRecordSchema>;
export type MembershipPin = z.infer<typeof membershipPinSchema>;
export type MembershipRosterEntry = z.infer<typeof membershipRosterEntrySchema>;
export type MembershipMember = { challenge: DeviceChallenge; memberKind: z.infer<typeof memberKindSchema> };
export type MembershipHead = {
  ownerId: string;
  key: KeyDomain;
  pin: MembershipPin;
  members: ReadonlyMap<string, MembershipMember>;
  previouslyEnrolled: ReadonlySet<string>;
  rotating: boolean;
};

/** SHA-256 over UTF-8 and P-256/SHA-256 over the exact canonical message. */
export type MembershipCrypto = {
  digest: (message: string) => Promise<string>;
  verify: (signing: string, signature: string, message: string) => Promise<boolean>;
};
const byId = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]) => {
  if (left < right) {
    return -1;
  }

  return left > right ? 1 : 0;
};

export function membershipMessage(payload: MembershipPayload): string {
  const { ownerId, key, epoch, signer, previous, change } = membershipPayloadSchema.parse(payload);

  return JSON.stringify([
    'visomi.vault-membership-transition',
    2,
    ownerId,
    key.product,
    key.domain,
    scopeTuple(key.scope),
    epoch,
    key.generation,
    signer,
    previous,
    change,
  ]);
}

export async function membershipCheckpoint(
  crypto: MembershipCrypto,
  payload: MembershipPayload,
  members: ReadonlyMap<string, MembershipMember>,
): Promise<string> {
  const { ownerId, key, epoch, previous } = payload;
  const summary = [...members]
    .sort(byId)
    .map(([id, { challenge, memberKind }]) => [id, challenge.keys.signing, challenge.keys.encryption, memberKind]);
  const digest = await crypto.digest(membershipMessage(payload));

  return crypto.digest(
    JSON.stringify([
      'visomi.vault-membership',
      2,
      ownerId,
      key.product,
      key.domain,
      scopeTuple(key.scope),
      epoch,
      key.generation,
      summary,
      previous,
      digest,
    ]),
  );
}

/** Compare scope independently of generation, which each transition validates separately. */
function sameScope(ownerId: string, left: KeyDomain, right: KeyDomain): boolean {
  return keyDomainId(ownerId, left) === keyDomainId(ownerId, { ...right, generation: left.generation });
}

export async function membershipRecipient(crypto: MembershipCrypto, challenge: DeviceChallenge, key: KeyDomain) {
  const { ownerId, deviceId, requestId, challenge: nonce, keys } = challenge;

  const fingerprint = await crypto.digest(deviceProofMessage(challenge));

  return {
    key,
    ownerId,
    deviceId,
    requestId,
    challenge: nonce,
    fingerprint,
    encryption: keys.encryption,
  };
}

async function verify(crypto: MembershipCrypto, signing: string, signature: string, message: string): Promise<void> {
  const valid = await crypto.verify(signing, signature, message);

  if (!valid) {
    throw new VaultError('corrupt');
  }
}

/** Validate and compute the next state before signing or accepting the record. */
export async function nextMembership(
  crypto: MembershipCrypto,
  raw: MembershipPayload,
  prior?: MembershipHead,
): Promise<MembershipHead> {
  const payload = membershipPayloadSchema.parse(raw);

  return applyMembership(crypto, payload, prior, new Set(prior?.previouslyEnrolled));
}

function requireMembershipContinuation(payload: MembershipPayload, prior: MembershipHead | undefined): void {
  const { ownerId, key, epoch, signer, previous, change } = payload;
  const genesis = change.kind === 'bootstrap' || change.kind === 'upgrade';

  if (genesis !== !prior || previous !== (prior?.pin.checkpoint ?? null)) {
    throw new VaultError('corrupt');
  }

  const invalidContinuation =
    prior &&
    (ownerId !== prior.ownerId ||
      !sameScope(ownerId, prior.key, key) ||
      !prior.members.has(signer) ||
      epoch !== prior.pin.epoch + 1 ||
      key.generation !== prior.key.generation + Number(change.kind === 'rotate'));

  if (invalidContinuation || (change.kind === 'bootstrap' && key.generation !== 1)) {
    throw new VaultError('corrupt');
  }
}

function bootstrapChallenge(payload: MembershipPayload, device: DeviceProof) {
  const { epoch, signer, ownerId } = payload;
  const { proof, ...challenge } = device;

  if (epoch !== 1 || signer !== challenge.deviceId || ownerId !== challenge.ownerId) {
    throw new VaultError('corrupt');
  }

  return { proof, challenge };
}

async function applyMembership(
  crypto: MembershipCrypto,
  payload: MembershipPayload,
  prior: MembershipHead | undefined,
  previouslyEnrolled: Set<string>,
): Promise<MembershipHead> {
  const { ownerId, key, epoch, signer, change } = payload;

  requireMembershipContinuation(payload, prior);

  const members = new Map(prior?.members);
  const add = (challenge: DeviceChallenge, memberKind: MembershipMember['memberKind']) => {
    if (
      previouslyEnrolled.has(challenge.deviceId) ||
      members.size >= 64 ||
      !sameScope(ownerId, key, challenge.key) ||
      (change.kind === 'upgrade'
        ? challenge.key.generation > key.generation
        : challenge.key.generation !== key.generation)
    ) {
      throw new VaultError('corrupt');
    }

    previouslyEnrolled.add(challenge.deviceId);
    members.set(challenge.deviceId, { challenge, memberKind });
  };
  const checkDelivery = async (challenge: DeviceChallenge, generation: number, delivery: DeviceDelivery) => {
    const expected = await membershipRecipient(crypto, challenge, { ...key, generation });

    if (deviceDeliveryLabel(expected) !== deviceDeliveryLabel(delivery.binding)) {
      throw new VaultError('corrupt');
    }
  };

  async function verifyHistory(challenge: DeviceChallenge, history: readonly DeviceDelivery[]): Promise<void> {
    let last = 0;

    for (const delivery of history) {
      const { generation } = delivery.binding.key;

      if (generation <= last || generation >= key.generation) {
        throw new VaultError('corrupt');
      }

      await checkDelivery(challenge, generation, delivery);

      last = generation;
    }
  }

  async function verifyRotation(deliveries: readonly DeviceDelivery[], wasRotating: boolean): Promise<void> {
    const recipients = new Set(deliveries.map(({ binding }) => binding.deviceId));

    if (!wasRotating || recipients.size !== members.size || deliveries.length !== members.size) {
      throw new VaultError('corrupt');
    }

    for (const delivery of deliveries) {
      const member = members.get(delivery.binding.deviceId);

      if (!member) {
        throw new VaultError('corrupt');
      }

      await checkDelivery(member.challenge, key.generation, delivery);
    }
  }

  let rotating = prior?.rotating ?? false;

  switch (change.kind) {
    case 'bootstrap': {
      const { proof, challenge } = bootstrapChallenge(payload, change.proof);

      await verify(crypto, challenge.keys.signing, proof, deviceProofMessage(challenge));

      add(challenge, change.memberKind);
      break;
    }
    case 'upgrade':
      for (const member of change.members) {
        add(member.challenge, member.memberKind);
      }

      if (members.get(signer)?.memberKind !== 'device') {
        throw new VaultError('corrupt');
      }

      rotating = change.requiresRotation;

      break;
    case 'approve': {
      if (rotating) {
        throw new VaultError('corrupt');
      }

      const { proof, ...challenge } = change.proof;

      await verify(crypto, challenge.keys.signing, proof, deviceProofMessage(challenge));

      add(challenge, change.memberKind);

      await checkDelivery(challenge, key.generation, change.delivery);

      await verifyHistory(challenge, change.history ?? []);

      break;
    }
    case 'revoke':
      revokeMembers(members, signer, change.deviceIds);

      rotating = true;
      break;
    case 'rotate': {
      await verifyRotation(change.deliveries, rotating);

      rotating = false;
      break;
    }
  }

  const checkpoint = await membershipCheckpoint(crypto, payload, members);

  return { ownerId, key, pin: { epoch, checkpoint }, members, previouslyEnrolled, rotating };
}

function revokeMembers(members: Map<string, MembershipMember>, signer: string, ids: readonly string[]): void {
  for (const id of ids) {
    if (id === signer || !members.delete(id)) {
      throw new VaultError('corrupt');
    }
  }
}

export async function verifyMembershipRecord(crypto: MembershipCrypto, input: unknown, prior?: MembershipHead) {
  const record = membershipRecordSchema.parse(input);

  return verifyParsedMembership(crypto, record, prior, new Set(prior?.previouslyEnrolled));
}

async function verifyParsedMembership(
  crypto: MembershipCrypto,
  record: MembershipRecord,
  prior: MembershipHead | undefined,
  previouslyEnrolled: Set<string>,
) {
  const next = await applyMembership(crypto, record.payload, prior, previouslyEnrolled);
  const signer = (prior ?? next).members.get(record.payload.signer);

  if (!signer || next.pin.checkpoint !== record.next) {
    throw new VaultError('corrupt');
  }

  await verify(crypto, signer.challenge.keys.signing, record.signature, membershipMessage(record.payload));

  return next;
}

export function requireMembershipRoster(head: MembershipHead, raw: readonly MembershipRosterEntry[]): void {
  const roster = new Map(raw.map((entry) => [entry.id, membershipRosterEntrySchema.parse(entry)]));

  if (roster.size !== raw.length || roster.size !== head.members.size) {
    throw new VaultError('corrupt');
  }

  for (const [id, { challenge }] of head.members) {
    const row = roster.get(id);

    if (
      row?.ownerId !== challenge.ownerId ||
      row.signing !== challenge.keys.signing ||
      row.encryption !== challenge.keys.encryption
    ) {
      throw new VaultError('corrupt');
    }
  }
}

export async function verifyMembershipLog(
  crypto: MembershipCrypto,
  input: unknown,
  pin: MembershipPin,
  ownerId: string,
  key: KeyDomain,
): Promise<MembershipHead> {
  const log = membershipLogSchema.parse(input);
  let head: MembershipHead | undefined;
  let anchored = false;
  // This replay owns the enrollment set. Only the final verified head escapes.
  const previouslyEnrolled = new Set<string>();

  for (const record of log.records) {
    const verified = await verifyParsedMembership(crypto, record, head, previouslyEnrolled);

    head = verified;
    anchored ||= head.pin.epoch === pin.epoch && head.pin.checkpoint === pin.checkpoint;
  }

  if (
    !head ||
    !anchored ||
    head.ownerId !== ownerId ||
    log.ownerId !== ownerId ||
    keyDomainId(ownerId, head.key) !== keyDomainId(ownerId, key)
  ) {
    throw new VaultError('corrupt');
  }

  return head;
}
