import { randomUUID } from 'node:crypto';

import { vaultSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { fixture, grant, resource } from './support/persistence';
import {
  authorize,
  deliver,
  identity,
  membershipHead,
  request,
  signedMembership,
  transition,
  vaultBase,
} from './support/vault';

it('rejects invalid legacy approvals through the router and only serves generation-one deliveries', async () => {
  const f = await fixture();
  const a = identity();
  const b = identity(a.encryption);
  const { proof: _signature, ...first } = await request(f.owner, f.target, a);
  const { key } = first;
  const { domain } = key;
  const path = `${vaultBase(f.target)}/devices`;
  const registry = eq(vaultSchema.keyScopes.scopeId, f.target.scopeId);

  await resource.db.insert(vaultSchema.keyScopes).values({ ...f.target, domain });

  await resource.db.insert(vaultSchema.keyDevices).values({
    ...f.target,
    domain,
    id: a.id,
    ownerId: first.ownerId,
    ...a.keys,
    challenge: first,
  });

  const submit = async (problem: 'epoch' | 'signer' | 'delivery' | 'history' | 'rotating' | 'none') => {
    const proof = await request(f.owner, f.target, b);

    if (problem === 'rotating') {
      await resource.db.update(vaultSchema.keyScopes).set({ phase: 'rotating' }).where(registry);
    }

    const delivery = deliver(proof);
    const body = {
      proof,
      delivery: problem === 'delivery' ? { ...delivery, binding: { ...delivery.binding, deviceId: a.id } } : delivery,
      ...(problem === 'history' ? { history: [delivery] } : {}),
    };
    const signer = problem === 'signer' ? b : a;
    const approval = {
      ...body,
      authorization: authorize(signer, key, problem === 'epoch' ? 2 : 1, 'approve', { body }),
    };

    return f.owner.call(`${path}/approve`, 'POST', approval);
  };

  await expect(submit('epoch')).resolves.toMatchObject({ status: 409, body: { error: 'device_state_conflict' } });

  await expect(submit('signer')).resolves.toMatchObject({ status: 403, body: { error: 'device_approval_required' } });

  const enrolled = eq(vaultSchema.keyDevices.id, a.id);

  await resource.db.update(vaultSchema.keyDevices).set({ removalRequested: true }).where(enrolled);

  await expect(submit('none')).resolves.toMatchObject({ status: 403, body: { error: 'device_approval_required' } });

  await resource.db.update(vaultSchema.keyDevices).set({ removalRequested: false }).where(enrolled);

  await expect(submit('delivery')).resolves.toMatchObject({ status: 400, body: { error: 'device_delivery_invalid' } });

  await expect(submit('history')).resolves.toMatchObject({ status: 400, body: { error: 'device_history_invalid' } });

  await expect(submit('rotating')).resolves.toMatchObject({ status: 409, body: { error: 'rotation_required' } });

  await resource.db.update(vaultSchema.keyScopes).set({ phase: 'ready' }).where(registry);

  const quota = Array.from({ length: 63 }, () => {
    const id = randomUUID();

    return { ...f.target, domain, id, ownerId: first.ownerId, ...a.keys, challenge: { ...first, deviceId: id } };
  });

  await resource.db.insert(vaultSchema.keyDevices).values(quota);

  await expect(submit('none')).resolves.toMatchObject({ status: 413, body: { error: 'device_quota' } });

  await resource.db.update(vaultSchema.keyScopes).set({ generation: 2 }).where(registry);

  await expect(f.owner.call(`${path}/${a.id}/delivery`)).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_delivery_unavailable' },
  });
});

it('upgrades a frozen legacy scope at generation two and then revokes and rotates', async () => {
  const f = await fixture();
  const owner = identity();
  const member = identity(owner.encryption);

  await grant(f, 'manager');

  const [{ proof: _ownerProof, ...first }, { proof: _memberProof, ...second }] = await Promise.all([
    request(f.owner, f.target, owner),
    request(f.member, f.target, member),
  ]);
  const { domain } = first.key;
  const key = { ...first.key, generation: 2 };
  const path = `${vaultBase(f.target)}/devices`;
  const legacyEpoch = 8;

  await resource.db.insert(vaultSchema.keyScopes).values({ ...f.target, domain, generation: 2, epoch: legacyEpoch });

  await resource.db.insert(vaultSchema.keyDevices).values(
    [first, second].map((challenge) => ({
      ...f.target,
      domain,
      id: challenge.deviceId,
      ownerId: challenge.ownerId,
      ...challenge.keys,
      challenge,
    })),
  );

  await grant(f, 'editor');

  await expect(f.owner.call(path)).resolves.toMatchObject({
    status: 200,
    body: { key, epoch: legacyEpoch, phase: 'rotating' },
  });

  const upgrade = await signedMembership(owner, {
    ownerId: first.ownerId,
    signer: owner.id,
    key,
    epoch: legacyEpoch + 1,
    previous: null,
    change: {
      kind: 'upgrade',
      requiresRotation: true,
      members: [first, second].map((challenge) => ({ challenge, memberKind: 'device' })),
    },
  });

  await expect(f.owner.call(`${path}/upgrade`, 'POST', upgrade)).resolves.toMatchObject({
    status: 200,
    body: { generation: 2, epoch: legacyEpoch + 1, phase: 'rotating' },
  });

  const head = await membershipHead(f.owner, f.target);
  const revoke = await transition(owner, head, { kind: 'revoke', deviceIds: [member.id] });

  await expect(f.owner.call(`${path}/revoke`, 'POST', revoke)).resolves.toMatchObject({
    status: 200,
    body: { generation: 2, epoch: legacyEpoch + 2, phase: 'rotating', removalRequested: [] },
  });

  const revoked = await membershipHead(f.owner, f.target);
  const rotate = await transition(owner, revoked, { kind: 'rotate', deliveries: [deliver(first, 3)] });

  await expect(f.owner.call(`${path}/rotate`, 'POST', rotate)).resolves.toMatchObject({
    status: 200,
    body: { generation: 3, epoch: legacyEpoch + 3, phase: 'ready' },
  });

  await expect(f.owner.call(`${path}/${owner.id}/delivery`)).resolves.toMatchObject({ status: 200, body: rotate });
});
