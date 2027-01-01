import {
  createCipheriv,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyPairKeyObjectResult,
  publicEncrypt,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto';

import {
  createOperationId,
  dataAad,
  dataEnvelopeSchema,
  syncBatchBody,
  syncPushReceiptSchema,
  deviceActionMessage,
  deviceChallengeSchema,
  deviceDeliveryLabel,
  deviceProofMessage,
  deviceProofSchema,
  membershipLogSchema,
  membershipMessage,
  nextMembership,
  syncReadBody,
  syncStateBody,
  syncStateDigest,
  syncStateUnit,
  verifyMembershipRecord,
  type CryptoScope,
  type DataContext,
  type DeviceChallenge,
  type DeviceDelivery,
  type DeviceAction,
  type KeyDomain,
  type MembershipHead,
  type MembershipPayload,
  type MembershipRecord,
  type DeviceProof,
  type SyncHead,
  type DataEnvelope,
} from '@visomi-stack/shared-db';
import { expect } from 'vitest';

import { membershipCrypto } from '../../../src/db/device-proof';

import type { fixture } from './persistence';

export type Fixture = Awaited<ReturnType<typeof fixture>>;
export type Client = Fixture['owner'];
export const domain = 'private-resources';
export const vaultBase = ({ tenantId, scopeId }: Fixture['target']) =>
  `/vault/tenants/${tenantId}/scopes/${scopeId}/domains/${domain}`;
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
export const identity = (encryption: KeyPairKeyObjectResult = generateKeyPairSync('rsa', { modulusLength: 3072 })) => {
  const signing = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

  return {
    signing,
    encryption,
    id: randomUUID(),
    keys: {
      signing: signing.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      encryption: encryption.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    },
  };
};
export type Identity = ReturnType<typeof identity>;

export async function request(client: Client, target: Fixture['target'], device: Identity) {
  const result = await client.call(`${vaultBase(target)}/devices/request`, 'POST', {
    deviceId: device.id,
    keys: device.keys,
  });

  expect(result.status).toBe(200);

  return prove(device, result.body);
}

export function prove(device: Identity, raw: unknown) {
  const challenge = deviceChallengeSchema.parse(raw);
  const proof = sign('sha256', Buffer.from(deviceProofMessage(challenge)), {
    key: device.signing.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');

  return deviceProofSchema.parse({ ...challenge, proof });
}

export function authorize(
  device: Identity,
  key: KeyDomain,
  epoch: number,
  action: DeviceAction['action'],
  {
    body,
    operationId = createOperationId(globalThis.crypto),
    target = key.scope,
  }: {
    body: unknown;
    operationId?: string;
    target?: CryptoScope;
  },
): DeviceAction {
  const value = {
    key,
    target,
    deviceId: device.id,
    epoch,
    action,
    operationId,
    bodyHash: digest(JSON.stringify(body)),
  };
  const signature = sign('sha256', Buffer.from(deviceActionMessage(value)), {
    key: device.signing.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');

  return { ...value, signature };
}

export function signedPull(
  csrf: string,
  device: Identity,
  key: KeyDomain,
  query: ({ protocol: number } | { protocols: number[] }) & {
    head: SyncHead;
    limit?: number;
    writerState?: true;
    signedState?: true;
    capacity?: { count: number; bytes: number };
  } = {
    protocol: 2,
    head: { cursor: 0, checkpoint: null },
  },
  { epoch = 1, target = key.scope }: { epoch?: number; target?: CryptoScope } = {},
) {
  const read = { ...query, limit: query.limit ?? 25 };

  return { ...read, authorization: authorize(device, key, epoch, 'sync', { target, body: syncReadBody(read, csrf) }) };
}

export async function signedState(
  device: Identity,
  membership: MembershipHead,
  head: SyncHead,
  envelopes: DataEnvelope[],
) {
  const units = envelopes.map(syncStateUnit).sort((a, b) => (a.objectId < b.objectId ? -1 : 1));
  const target = membership.key.scope;
  const stateDigest = await syncStateDigest(units, head, membership.key, target, membershipCrypto.digest);
  const body = { head, stateDigest, membershipCheckpoint: membership.pin.checkpoint };

  return {
    ...body,
    authorization: authorize(device, membership.key, membership.pin.epoch, 'sync', {
      body: syncStateBody(body),
      target,
    }),
  };
}

export function deliver(
  challenge: DeviceChallenge,
  generation = challenge.key.generation,
  raw = Buffer.alloc(32, 7),
): DeviceDelivery {
  const binding = {
    key: { ...challenge.key, generation },
    ownerId: challenge.ownerId,
    deviceId: challenge.deviceId,
    requestId: challenge.requestId,
    challenge: challenge.challenge,
    fingerprint: digest(deviceProofMessage(challenge)),
    encryption: challenge.keys.encryption,
  };
  const ciphertext = publicEncrypt(
    {
      key: createPublicKey({ key: Buffer.from(challenge.keys.encryption, 'base64url'), format: 'der', type: 'spki' }),
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(deviceDeliveryLabel(binding)),
    },
    raw,
  ).toString('base64url');

  return { format: 'visomi.device-key', version: 1, algorithm: 'RSA-OAEP-3072-SHA-256', binding, ciphertext };
}

export async function boot<F extends Pick<Fixture, 'owner' | 'target'>>(f: F, device: Identity) {
  const proof = await request(f.owner, f.target, device);
  const resultBody = await bootstrapBody(device, proof);

  const result = await f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', resultBody);

  expect(result.status).toBe(200);

  return proof;
}

export async function bootstrapBody(device: Identity, proof: DeviceProof) {
  const payload: MembershipPayload = {
    ownerId: proof.ownerId,
    signer: device.id,
    key: proof.key,
    epoch: 1,
    previous: null,
    change: { kind: 'bootstrap', memberKind: 'device', proof },
  };

  const result2 = await signedMembership(device, payload);

  return { primary: result2 };
}

export async function membershipHead(client: Client, target: Fixture['target']) {
  const roster = await client.call(`${vaultBase(target)}/devices`);
  const log = membershipLogSchema.parse((roster.body as { membership?: unknown }).membership);
  let head: MembershipHead | undefined;

  for (const record of log.records) {
    const result3 = await verifyMembershipRecord(membershipCrypto, record, head);

    head = result3;
  }

  return head!;
}

export async function transition(device: Identity, head: MembershipHead, change: MembershipPayload['change']) {
  const payload = {
    ownerId: head.ownerId,
    signer: device.id,
    key: { ...head.key, generation: head.key.generation + Number(change.kind === 'rotate') },
    epoch: head.pin.epoch + 1,
    previous: head.pin.checkpoint,
    change,
  };

  return signedMembership(device, payload, head);
}

export async function signedMembership(
  device: Identity,
  payload: MembershipPayload,
  head?: MembershipHead,
): Promise<MembershipRecord> {
  const next = await nextMembership(membershipCrypto, payload, head).then(
    (state) => state.pin.checkpoint,
    () => digest('invalid fixture'),
  );
  const signature = sign('sha256', Buffer.from(membershipMessage(payload)), {
    key: device.signing.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');

  return { version: 2, payload, next, signature };
}

export function pushHead(input: unknown): SyncHead {
  const { cursor, checkpoint } = syncPushReceiptSchema.parse(input);

  return { cursor, checkpoint };
}

export function push(
  device: Identity,
  challenge: DeviceChallenge,
  {
    head = { cursor: 0, checkpoint: null },
    epoch = 1,
    revision = 1,
    id = randomUUID(),
    kind = 'record',
    generation = challenge.key.generation,
    target = challenge.key.scope,
    plaintext,
    rawDataKey = Buffer.alloc(32, 7),
  }: {
    head?: SyncHead;
    epoch?: number;
    revision?: number;
    id?: string;
    kind?: DataContext['kind'];
    generation?: number;
    target?: CryptoScope;
    plaintext?: Buffer;
    rawDataKey?: Buffer<ArrayBuffer>;
  } = {},
) {
  const context: DataContext = {
    key: { ...challenge.key, generation },
    target,
    objectId: id,
    schemaVersion: 1,
    revision,
    kind,
    previousCheckpoint: head.checkpoint,
  };
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', rawDataKey, nonce);

  cipher.setAAD(Buffer.from(dataAad(context)));
  const value = plaintext ?? (kind === 'tombstone' ? Buffer.alloc(0) : Buffer.from('Synthetic secret payload'));
  const padded = Buffer.alloc(Math.max(4096, 2 ** Math.ceil(Math.log2(value.length + 4))));

  padded.writeUInt32BE(value.length);
  value.copy(padded, 4);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]).toString('base64url');
  const envelope = dataEnvelopeSchema.parse({
    format: 'visomi.data',
    version: 2,
    algorithm: 'A256GCM',
    context,
    nonce: nonce.toString('base64url'),
    ciphertext,
  });
  const operationId = createOperationId(globalThis.crypto);
  const body = { protocol: 2 as const, operationId, writes: [{ expectedRevision: revision - 1, envelope }], head };

  return {
    ...body,
    authorization: authorize(device, context.key, epoch, 'sync', { body: syncBatchBody(body), operationId, target }),
  };
}
