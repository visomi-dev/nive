import { persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { and, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { fixture, grant, pairingNotice, resource, vaultNotice } from './support/persistence';
import {
  boot,
  deliver,
  identity,
  membershipHead,
  request,
  push,
  signedPull,
  transition,
  vaultBase,
} from './support/vault';

it('freezes on unsigned cloud changes and commits one signed successor before rotating', async () => {
  const f = await fixture();
  const a = identity();
  const b = identity(a.encryption);
  const c = identity(a.encryption);
  const key = await boot(f, a);
  const path = `${vaultBase(f.target)}/devices`;

  await grant(f, 'manager');

  const unsignedProof = await request(f.member, f.target, b);

  await expect(
    f.owner.call(`${path}/approve`, 'POST', { proof: unsignedProof, delivery: deliver(unsignedProof) }),
  ).resolves.toMatchObject({ status: 400, body: { error: 'request_invalid' } });

  const staleProof = await request(f.member, f.target, b);
  const current = await membershipHead(f.owner, f.target);
  const signed = await transition(a, current, {
    kind: 'approve',
    memberKind: 'device',
    proof: staleProof,
    delivery: deliver(staleProof),
  });
  const forged = {
    ...signed,
    payload: { ...signed.payload, change: { ...signed.payload.change, memberKind: 'recovery' } },
  };

  await expect(f.owner.call(`${path}/approve`, 'POST', forged)).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_proof_invalid' },
  });

  const member = await request(f.member, f.target, b);
  const third = await request(f.owner, f.target, c);
  const first = await membershipHead(f.owner, f.target);
  const approve = await transition(a, first, {
    kind: 'approve',
    memberKind: 'device',
    proof: member,
    delivery: deliver(member),
  });

  await expect(f.owner.call(`${path}/approve`, 'POST', approve)).resolves.toMatchObject({ status: 200 });

  const second = await membershipHead(f.owner, f.target);
  const approveC = await transition(a, second, {
    kind: 'approve',
    memberKind: 'device',
    proof: third,
    delivery: deliver(third),
  });

  await expect(f.owner.call(`${path}/approve`, 'POST', approveC)).resolves.toMatchObject({ status: 200 });

  const head = await membershipHead(f.owner, f.target);

  await grant(f, 'blocked');

  for (const signer of [identity(a.encryption), b]) {
    const unauthorized = await transition(signer, head, { kind: 'revoke', deviceIds: [c.id] });

    await expect(f.owner.call(`${path}/revoke`, 'POST', unauthorized)).resolves.toMatchObject({
      status: 403,
      body: { error: 'device_approval_required' },
    });
  }

  const frozen = await f.owner.call(path);

  expect(frozen.body).toMatchObject({ epoch: head.pin.epoch, phase: 'rotating' });
  const currentHead = await membershipHead(f.owner, f.target);

  expect(currentHead.members.has(b.id)).toBe(true);
  const remove = await transition(a, head, { kind: 'revoke', deviceIds: [b.id] });

  await expect(
    f.owner.call(`${path}/revoke`, 'POST', {
      ...remove,
      payload: { ...remove.payload, previous: first.pin.checkpoint },
    }),
  ).resolves.toMatchObject({ status: 409, body: { error: 'device_state_conflict' } });

  const markPending = (removalRequested: boolean) =>
    resource.db.update(vaultSchema.keyDevices).set({ removalRequested }).where(eq(vaultSchema.keyDevices.id, c.id));

  await markPending(true);

  const revokes = await Promise.all([
    f.owner.call(`${path}/revoke`, 'POST', remove),
    f.owner.call(`${path}/revoke`, 'POST', remove),
  ]);

  expect(revokes.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(revokes.find(({ status }) => status === 200)?.body).toMatchObject({
    phase: 'rotating',
    checkpoint: remove.next,
    removalRequested: [c.id],
  });
  const remaining = await membershipHead(f.owner, f.target);
  const firstRotate = await transition(a, remaining, {
    kind: 'rotate',
    deliveries: [deliver(key, 2, Buffer.alloc(32, 9)), deliver(third, 2, Buffer.alloc(32, 9))],
  });
  const secondRotate = await transition(c, remaining, {
    kind: 'rotate',
    deliveries: [deliver(key, 2, Buffer.alloc(32, 8)), deliver(third, 2, Buffer.alloc(32, 8))],
  });

  await expect(f.owner.call(`${path}/rotate`, 'POST', firstRotate)).resolves.toMatchObject({
    status: 409,
    body: { error: 'rotation_incomplete' },
  });

  await markPending(false);

  pairingNotice.mockClear();
  vaultNotice.mockClear();

  expect(secondRotate.next).not.toBe(firstRotate.next);
  const rotations = await Promise.all([
    f.owner.call(`${path}/rotate`, 'POST', firstRotate),
    f.owner.call(`${path}/rotate`, 'POST', secondRotate),
  ]);

  expect(rotations.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(vaultNotice).toHaveBeenCalledExactlyOnceWith(f.target.scopeId, 'private-resources', 0);
  expect(pairingNotice).not.toHaveBeenCalled();
  const committed = await membershipHead(f.owner, f.target);
  const rows = await resource.db
    .select()
    .from(vaultSchema.keyMembership)
    .where(eq(vaultSchema.keyMembership.scopeId, f.target.scopeId));

  expect(rows).toHaveLength(5);
  expect(committed.key.generation).toBe(2);
  expect(committed.members.has(b.id)).toBe(false);

  await expect(f.owner.call(`${path}/rotate`, 'POST', firstRotate)).resolves.toMatchObject({
    status: 409,
    body: { error: 'device_state_conflict' },
  });

  await expect(f.owner.call(`${path}/${c.id}/delivery`)).resolves.toMatchObject({
    status: 200,
    body: { next: committed.pin.checkpoint },
  });
});

it('denies vault operations without a signed bootstrap', async () => {
  const f = await fixture();
  const primary = identity();
  const peer = identity(primary.encryption);
  const signer = await boot(f, primary);
  const proof = await request(f.owner, f.target, peer);
  const head = await membershipHead(f.owner, f.target);
  const approval = await transition(primary, head, {
    kind: 'approve',
    memberKind: 'device',
    proof,
    delivery: deliver(proof),
  });
  const revoke = await transition(primary, head, { kind: 'revoke', deviceIds: [peer.id] });
  const rotate = await transition(primary, head, { kind: 'rotate', deliveries: [deliver(signer, 2)] });
  const path = vaultBase(f.target);
  const denied = { status: 409, body: { error: 'device_state_conflict' } };
  const wrongChange = { status: 400, body: { error: 'device_proof_invalid' } };

  await expect(f.owner.call(`${path}/devices/approve`, 'POST', revoke)).resolves.toMatchObject(wrongChange);

  await expect(f.owner.call(`${path}/devices/revoke`, 'POST', approval)).resolves.toMatchObject(wrongChange);

  await expect(f.owner.call(`${path}/devices/${primary.id}/delivery`)).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_delivery_unavailable' },
  });

  const { keyMembership, keyScopes } = vaultSchema;

  await resource.db
    .delete(keyMembership)
    .where(and(eq(keyMembership.tenantId, f.target.tenantId), eq(keyMembership.scopeId, f.target.scopeId)));

  await expect(f.owner.call(`${path}/devices`)).resolves.toMatchObject(denied);

  await expect(
    f.owner.call(`${path}/sync/pull`, 'POST', signedPull(f.owner.browserAuth.csrf, primary, signer.key)),
  ).resolves.toMatchObject(denied);

  await resource.db
    .update(keyScopes)
    .set({ membershipHead: null })
    .where(and(eq(keyScopes.tenantId, f.target.tenantId), eq(keyScopes.scopeId, f.target.scopeId)));

  await expect(f.owner.call(`${path}/devices`)).resolves.toMatchObject(denied);

  await expect(f.owner.call(`${path}/devices/${primary.id}/delivery`)).resolves.toMatchObject(denied);

  await expect(
    f.owner.call(`${path}/devices/request`, 'POST', { deviceId: peer.id, keys: peer.keys }),
  ).resolves.toMatchObject(denied);

  await expect(f.owner.call(`${path}/devices/pairing`, 'POST', proof)).resolves.toMatchObject(denied);

  await expect(f.owner.call(`${path}/devices/approve`, 'POST', approval)).resolves.toMatchObject(denied);

  await expect(f.owner.call(`${path}/devices/revoke`, 'POST', revoke)).resolves.toMatchObject(denied);

  await expect(f.owner.call(`${path}/devices/rotate`, 'POST', rotate)).resolves.toMatchObject(denied);

  await expect(
    f.owner.call(`${path}/sync/pull`, 'POST', signedPull(f.owner.browserAuth.csrf, primary, signer.key)),
  ).resolves.toMatchObject(denied);

  await expect(f.owner.call(`${path}/sync/push`, 'POST', push(primary, signer))).resolves.toMatchObject(denied);
});

it('rejects a device revoke that includes another account in a backed Personal vault', async () => {
  const f = await fixture();
  const primary = identity();
  const path = `${vaultBase(f.target)}/devices`;

  await resource.db
    .update(persistenceSchema.scopes)
    .set({ objectBackup: true })
    .where(eq(persistenceSchema.scopes.id, f.target.scopeId));

  await boot(f, primary);

  await grant(f, 'manager');

  const applicant = identity(primary.encryption);
  const otherDevice = await request(f.member, f.target, applicant);
  const before = await membershipHead(f.owner, f.target);
  const approval = await transition(primary, before, {
    kind: 'approve',
    memberKind: 'device',
    proof: otherDevice,
    delivery: deliver(otherDevice),
  });

  await expect(f.owner.call(`${path}/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

  const head = await membershipHead(f.owner, f.target);
  const revoke = await transition(primary, head, { kind: 'revoke', deviceIds: [applicant.id] });

  await expect(f.owner.call(`${path}/revoke`, 'POST', revoke)).resolves.toMatchObject({
    status: 403,
    body: { error: 'scope_access_denied' },
  });

  const current = await membershipHead(f.owner, f.target);

  expect(current.pin).toEqual(head.pin);

  await grant(f, 'editor');

  await expect(f.member.call(`${path}/revoke`, 'POST', revoke)).resolves.toMatchObject({
    status: 403,
    body: { error: 'scope_access_denied' },
  });
});
