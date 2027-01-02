import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

import {
  deviceProofMessage,
  membershipMessage,
  nextMembership,
  type DeviceChallenge,
  type KeyDomain,
  type MembershipPayload,
  type MembershipRecord,
} from '@visomi-stack/shared-db';
import { expect, it, vi } from 'vitest';

import type { Access, ScopeAccess } from '../access/service';

import { membershipCrypto } from './device-proof';
import { appendMembership, committedMembership, requireHouseholdRecoveryCapacity } from './membership';

async function fixture() {
  const target = { tenantId: randomUUID(), scopeId: randomUUID() };
  const ownerId = randomUUID();
  const key: KeyDomain = {
    product: 'synthetic-example',
    domain: 'private-resources',
    generation: 1,
    scope: { kind: 'resource', tenantId: target.tenantId, resourceId: target.scopeId, groupId: null },
  };
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signature = (message: string) =>
    sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const challenge: DeviceChallenge = {
    format: 'visomi.device-enrollment',
    version: 1,
    ownerId,
    key,
    deviceId: randomUUID(),
    requestId: randomUUID(),
    challenge: Buffer.alloc(32).toString('base64url'),
    expiresAt: '2030-01-01T00:00:00.000Z',
    keys: {
      signing: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      encryption: Buffer.alloc(422).toString('base64url'),
    },
  };
  const payload: MembershipPayload = {
    key,
    ownerId,
    epoch: 1,
    signer: challenge.deviceId,
    previous: null,
    change: {
      kind: 'bootstrap',
      memberKind: 'device',
      proof: { ...challenge, proof: signature(deviceProofMessage(challenge)) },
    },
  };
  const next = await nextMembership(membershipCrypto, payload);
  const record: MembershipRecord = {
    payload,
    next: next.pin.checkpoint,
    signature: signature(membershipMessage(payload)),
    version: 2,
  };
  const values = vi.fn();
  const tx = {
    select: () => ({ from: () => ({ where: () => Object.assign([], { orderBy: () => [] }) }) }),
    update: () => ({ set: () => ({ where: () => ({ returning: () => [] }) }) }),
    insert: vi.fn(() => ({ values })),
  };
  const context = {
    tx,
    target,
    actor: { principal: { id: ownerId } },
    membership: { owner: true },
  } as unknown as ScopeAccess;
  const registry = {
    ...target,
    domain: key.domain,
    generation: 1,
    epoch: 1,
    phase: 'ready' as const,
    membershipHead: null,
    acceptedWrites: 0,
    nonceRotationRequired: false,
    deferredRecovery: null,
  };

  return { registry, record, key, context, values, access: {} as Access };
}

it('leaves the log untouched when the in-transaction compare-and-set loses', async () => {
  const { access, context, key, record, registry, values } = await fixture();

  await expect(appendMembership(access, context, key, { record }, registry)).rejects.toThrow('device_state_conflict');

  // The enclosing transaction rolls back the device write. There must never be a second log successor.
  expect(values).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: record.payload.signer }));
});

it('rejects a registry that points at a missing committed log', async () => {
  const { access, context, key, record, registry, values } = await fixture();
  const payload: MembershipPayload = {
    ...record.payload,
    epoch: 2,
    previous: record.next,
    change: { kind: 'revoke', deviceIds: [randomUUID()] },
  };

  await expect(
    appendMembership(
      access,
      context,
      key,
      { record: { ...record, payload } },
      { ...registry, membershipHead: record.next },
    ),
  ).rejects.toThrow('device_state_conflict');

  expect(values).not.toHaveBeenCalled();
});

it('rejects a committed log starting with a membership change', async () => {
  const { record } = await fixture();
  const payload: MembershipPayload = {
    ...record.payload,
    epoch: 2,
    previous: record.next,
    change: { kind: 'revoke', deviceIds: [randomUUID()] },
  };

  expect(committedMembership([{ record: { ...record, payload } }])).toBeUndefined();
});

it('counts an uninitialized Household as having no recovery identities', async () => {
  const { context } = await fixture();

  expect(() => requireHouseholdRecoveryCapacity(context)).not.toThrow();
});
