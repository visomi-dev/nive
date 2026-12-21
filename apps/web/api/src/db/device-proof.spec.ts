import { readFileSync } from 'node:fs';
import { generateKeyPairSync, sign } from 'node:crypto';

import {
  deviceActionSchema,
  deviceProofSchema,
  deviceActionMessage,
  selectSyncProtocol,
  syncPushReceiptSchema,
  syncPushRequestSchema,
  syncReadBody,
  syncReadSchema,
  syncWriteBody,
  type DeviceAction,
} from '@visomi-stack/shared-db';
import { describe, expect, it } from 'vitest';

import { publicHash, verifyDeviceAction, verifyDeviceProof } from './device-proof';

const fixture = JSON.parse(
  readFileSync(new URL('../../../../../libs/shared/db/fixtures/devices-v1.json', import.meta.url), 'utf8'),
);
const proof = deviceProofSchema.parse({ ...fixture.challenge, proof: fixture.proof });

describe('server device proof verification', () => {
  it('rejects an invalid signature, malformed SPKI and unexpected key profiles with controlled errors', () => {
    expect(() => verifyDeviceProof(proof)).not.toThrow();
    expect(() => verifyDeviceProof({ ...proof, proof: Buffer.alloc(64).toString('base64url') })).toThrow(
      'device_proof_invalid',
    );
    expect(() =>
      verifyDeviceProof({ ...proof, keys: { ...proof.keys, signing: Buffer.alloc(91).toString('base64url') } }),
    ).toThrow('device_proof_invalid');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const exportKey = (key: typeof rsa.publicKey) => key.export({ type: 'spki', format: 'der' }).toString('base64url');

    expect(() => verifyDeviceProof({ ...proof, keys: { ...proof.keys, signing: exportKey(rsa.publicKey) } })).toThrow(
      'device_proof_invalid',
    );
    expect(() => verifyDeviceProof({ ...proof, keys: { ...proof.keys, signing: exportKey(ec.publicKey) } })).toThrow(
      'device_proof_invalid',
    );
    expect(() =>
      verifyDeviceProof({ ...proof, keys: { ...proof.keys, encryption: exportKey(rsa.publicKey) } }),
    ).toThrow('device_proof_invalid');
    expect(() => verifyDeviceProof({ ...proof, keys: { ...proof.keys, encryption: exportKey(ec.publicKey) } })).toThrow(
      'device_proof_invalid',
    );
    const exponent = generateKeyPairSync('rsa', { modulusLength: 3072, publicExponent: 3 });

    expect(() =>
      verifyDeviceProof({ ...proof, keys: { ...proof.keys, encryption: exportKey(exponent.publicKey) } }),
    ).toThrow('device_proof_invalid');
  });
  it('binds action signatures to the normalized body as well as the device key', () => {
    const device = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const signing = device.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const body = { deviceId: proof.deviceId };
    const value = {
      key: proof.key,
      target: proof.key.scope,
      deviceId: proof.deviceId,
      operationId: proof.requestId,
      epoch: 1,
      action: 'sync' as const,
      bodyHash: publicHash(JSON.stringify(body)),
    };
    const signature = sign('sha256', Buffer.from(deviceActionMessage(value)), {
      key: device.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    const action: DeviceAction = { ...value, signature };

    expect(() => verifyDeviceAction(signing, action, body)).not.toThrow();
    expect(() => verifyDeviceAction(signing, { ...action, bodyHash: publicHash('changed') }, body)).toThrow(
      'device_proof_invalid',
    );
    expect(() =>
      verifyDeviceAction(signing, { ...action, signature: Buffer.alloc(64).toString('base64url') }, body),
    ).toThrow('device_proof_invalid');
  });
});

const sync = JSON.parse(
  readFileSync(new URL('../../../../../libs/shared/db/fixtures/sync-v1.json', import.meta.url), 'utf8'),
) as {
  csrf: string;
  signing: string;
  requests: Record<string, unknown>;
  pulls: Record<
    string,
    { request: string; protocols?: number[]; response: { body: { protocol?: number; error?: string } } }
  >;
  pushes: Record<string, { request: unknown; response: { body: unknown } }>;
};

describe('public signed v1 sync transcript exchanges', () => {
  const protocol = { supported: [1], minimum: 1 };

  it.each(Object.entries(sync.pushes))('verifies push %s', (_id, { request, response }) => {
    const write = syncPushRequestSchema.parse(request);
    const receipt = syncPushReceiptSchema.parse(response.body);

    if ('writes' in write) {
      throw new Error('Expected a v1 transcript');
    }

    expect(selectSyncProtocol(write.protocols ?? [write.protocol], protocol)).toBe(receipt.protocol);
    expect(write.protocol).toBe(receipt.protocol);
    const authorization = deviceActionSchema.parse(write.authorization);
    const body = syncWriteBody(write);

    expect(authorization.operationId).toBe(write.operationId);
    expect(authorization.target).toEqual(write.envelope.context.target);
    expect(() => verifyDeviceAction(sync.signing, authorization, body)).not.toThrow();
    expect(() =>
      verifyDeviceAction(
        sync.signing,
        { ...authorization, target: { kind: 'tenant', tenantId: authorization.target.tenantId } },
        body,
      ),
    ).toThrow('device_proof_invalid');
    expect(() =>
      verifyDeviceAction(
        sync.signing,
        { ...authorization, key: { ...authorization.key, domain: 'other-vault' } },
        body,
      ),
    ).toThrow('device_proof_invalid');
  });

  it.each(Object.entries(sync.pulls))('verifies pull %s', (_id, { request, protocols, response }) => {
    const original = syncReadSchema.parse(sync.requests[request]);
    const read = syncReadSchema.parse(protocols ? { ...original, protocols } : original);
    const offer = 'protocols' in read ? read.protocols : [read.protocol];
    const selected = selectSyncProtocol(offer, protocol);
    const authorization = read.authorization!;

    if (response.body.error === 'device_proof_invalid') {
      expect(selected).toBe(protocol.minimum);
      expect(() => verifyDeviceAction(sync.signing, authorization, syncReadBody(read, sync.csrf))).toThrow(
        response.body.error,
      );
    } else {
      expect(selected).toBe(response.body.protocol);
      expect(() => verifyDeviceAction(sync.signing, authorization, syncReadBody(read, sync.csrf))).not.toThrow();
    }
  });
});
