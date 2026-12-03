import { vaultSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { fixture, grant, pairingNotice, resource } from './support/persistence';
import {
  authorize,
  boot,
  deliver,
  identity,
  membershipHead,
  request,
  signedMembership,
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

  const legacyProof = await request(f.member, f.target, b);
  const legacy = { proof: legacyProof, delivery: deliver(legacyProof) };

  await expect(
    f.owner.call(`${path}/approve`, 'POST', {
      ...legacy,
      authorization: authorize(a, key.key, 1, 'approve', { body: legacy }),
    }),
  ).resolves.toMatchObject({ status: 409, body: { error: 'device_state_conflict' } });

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

  expect(secondRotate.next).not.toBe(firstRotate.next);
  const rotations = await Promise.all([
    f.owner.call(`${path}/rotate`, 'POST', firstRotate),
    f.owner.call(`${path}/rotate`, 'POST', secondRotate),
  ]);

  expect(rotations.map(({ status }) => status).sort()).toEqual([200, 409]);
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

it('requires explicit signed genesis before a generation-one legacy scope can revoke', async () => {
  const f = await fixture();
  const a = identity();
  const b = identity(a.encryption);
  const proof = await request(f.owner, f.target, a);
  const { proof: _firstSignature, ...first } = proof;
  const { domain } = first.key;
  const path = `${vaultBase(f.target)}/devices`;

  await resource.db.insert(vaultSchema.keyScopes).values({ ...f.target, domain });

  await resource.db.insert(vaultSchema.keyDevices).values({
    ...f.target,
    domain,
    id: a.id,
    ownerId: first.ownerId,
    ...a.keys,
    challenge: first,
  });

  const recipient = await request(f.owner, f.target, b);
  const body = { proof: recipient, delivery: deliver(recipient) };
  const approval = { ...body, authorization: authorize(a, first.key, 1, 'approve', { body }) };

  await expect(f.owner.call(`${path}/${a.id}/delivery`)).resolves.toMatchObject({ status: 404 });

  pairingNotice.mockClear();

  await expect(f.owner.call(`${path}/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

  expect(pairingNotice).toHaveBeenCalledExactlyOnceWith(recipient.ownerId);

  await expect(f.owner.call(`${path}/${b.id}/delivery`)).resolves.toMatchObject({
    status: 200,
    body: { witness: { kind: 'enrollment', proof: recipient, delivery: body.delivery } },
  });

  const roster = await f.owner.call(path);

  expect(roster.body).not.toHaveProperty('membership');
  const remove = { deviceId: b.id };

  await expect(
    f.owner.call(`${path}/revoke`, 'POST', {
      ...remove,
      authorization: authorize(a, first.key, 2, 'revoke', { body: remove }),
    }),
  ).resolves.toMatchObject({ status: 400 });

  const { proof: _secondSignature, ...second } = recipient;
  const upgrade = await signedMembership(a, {
    ownerId: first.ownerId,
    signer: a.id,
    key: first.key,
    epoch: 3,
    previous: null,
    change: {
      kind: 'upgrade',
      requiresRotation: false,
      members: [first, second].map((challenge) => ({ challenge, memberKind: 'device' })),
    },
  });

  const kindMismatch = await f.owner.call(`${path}/revoke`, 'POST', upgrade);

  expect(kindMismatch).toMatchObject({ status: 400, body: { error: 'device_proof_invalid' } });

  await expect(f.owner.call(`${path}/approve`, 'POST', upgrade)).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_proof_invalid' },
  });

  await expect(
    f.owner.call(`${path}/revoke`, 'POST', {
      ...upgrade,
      payload: { ...upgrade.payload, change: { kind: 'revoke', deviceIds: [b.id] } },
    }),
  ).resolves.toMatchObject({ status: 409, body: { error: 'device_state_conflict' } });

  const badUpgrade = await signedMembership(a, {
    ...upgrade.payload,
    change: { kind: 'upgrade', requiresRotation: false, members: [{ challenge: first, memberKind: 'device' }] },
  });

  await expect(f.owner.call(`${path}/upgrade`, 'POST', badUpgrade)).resolves.toMatchObject({
    status: 409,
    body: { error: 'device_state_conflict' },
  });

  await expect(f.owner.call(`${path}/upgrade`, 'POST', upgrade)).resolves.toMatchObject({ status: 200 });

  await expect(f.owner.call(`${path}/${b.id}/delivery`)).resolves.toMatchObject({ status: 404 });

  const head = await membershipHead(f.owner, f.target);

  expect(head.pin.checkpoint).toBe(upgrade.next);

  const record = await transition(a, head, {
    kind: 'revoke',
    deviceIds: [b.id],
  });

  await expect(f.owner.call(`${path}/revoke`, 'POST', record)).resolves.toMatchObject({ status: 200 });
});
