import { randomUUID } from 'node:crypto';

import { householdCreatedInviteSchema, householdDirectorySchema } from '@nive/household/access';
import { authSchema, persistenceSchema } from '@visomi-stack/backend-db';
import { exampleWorkspaceTargetSchema } from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';

import { browserSession, fixture, pairingNotice, resource, vaultNotice } from './persistence';
import { boot, deliver, identity, membershipHead, prove, transition, vaultBase } from './vault';

export const inviteEmail = 'synthetic-unregistered@example.test';
export const label = 'Synthetic member';
export const denied = { status: 403, body: { error: 'scope_access_denied' } };
export const unavailable = { status: 404, body: { error: 'household_invite_unavailable' } };

export async function household() {
  const f = await fixture();
  const { owner } = f;
  const created = await owner.call('/vault/workspaces/setup', 'POST', { kind: 'family' });

  expect(created.status).toBe(200);
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const path = vaultBase(target);
  const access = `${path}/devices/household`;
  const signer = identity();
  const first = await boot({ ...f, target }, signer);

  return { ...f, target, path, access, signer, first };
}
export type Household = Awaited<ReturnType<typeof household>>;
export type Client = Household['owner'];

export async function fresh(client: Client, authenticatedAt = Date.now()) {
  const session = await browserSession({ ...client.actor.principal, authenticatedAt, secondFactor: 'email' });

  return { cookie: `visomi.sid=${session.cookie}`, 'x-csrf-token': session.csrf };
}

export async function invite(room: Household, email = inviteEmail, admin = room.owner) {
  const result = await admin.call(`${room.access}/invites`, 'POST', { email });

  expect(result.status).toBe(200);
  expect(result.cache).toBe('no-store');

  const { id, secret } = householdCreatedInviteSchema.parse(result.body);
  const path = `${room.access}/invites/${id}`;
  const enroll = (client: Client, step: object) => client.call(`${path}/enrollment`, 'POST', { ...step, secret });

  return { id, secret, path, enroll };
}

export async function joinHousehold(
  room: Household,
  recipient: Client,
  administrator = room.owner,
  signer = room.signer,
  competingMembership = false,
) {
  const email = recipient.actor.principal.email!;
  const account = eq(authSchema.users.id, recipient.actor.principal.id);
  const invitation = await invite(room, email, administrator);
  const { enroll, path } = invitation;
  const { owner, target } = room;
  const before = await membershipHead(owner, target);
  const device = identity();
  const requested = await enroll(recipient, { step: 'request', device: { deviceId: device.id, keys: device.keys } });

  expect(requested.status).toBe(200);
  const proof = prove(device, requested.body);

  await expect(enroll(recipient, { step: 'publish', proof })).resolves.toMatchObject({ status: 200 });

  // The API validates the relay order and signer pin. The browsers authenticate the opaque messages.
  const r1 = Buffer.alloc(96, 1).toString('base64url');
  const a1 = {
    loginResponse: Buffer.alloc(320, 2).toString('base64url'),
    signer: { deviceId: signer.id, signing: signer.keys.signing, membership: before.pin },
  };
  const r2 = Buffer.alloc(64, 3).toString('base64url');
  const code = (message: object) => enroll(recipient, { step: 'code', requestId: proof.requestId, message });

  await expect(code({ step: 'r1', r1 })).resolves.toMatchObject({ status: 200 });

  await expect(administrator.call(`${path}/review`)).resolves.toMatchObject({ status: 200, body: proof });

  await expect(administrator.call(`${path}/origin`)).resolves.toMatchObject({
    status: 200,
    body: { memberId: invitation.id, origin: { device: 'unknown', country: null } },
  });

  await expect(administrator.call(`${path}/code`, 'POST', { message: { step: 'a1', a1 } })).resolves.toMatchObject({
    status: 200,
  });

  const record = await transition(signer, before, {
    kind: 'approve',
    memberKind: 'device',
    proof,
    delivery: deliver(proof),
  });

  await expect(administrator.call(`${path}/approve`, 'POST', record)).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_proof_invalid' },
  });

  await expect(code({ step: 'r2', r2 })).resolves.toMatchObject({ status: 200 });

  await resource.db
    .update(authSchema.users)
    .set({ email: `${invitation.id}@example.test` })
    .where(account);

  await expect(administrator.call(`${path}/approve`, 'POST', record)).resolves.toMatchObject(unavailable);

  await resource.db.update(authSchema.users).set({ email }).where(account);

  if (competingMembership) {
    const { memberships } = persistenceSchema;
    const householdId = randomUUID();

    await resource.db.insert(memberships).values({
      tenantId: target.tenantId,
      userId: recipient.actor.principal.id,
      householdRole: 'member',
      householdId,
      householdLabel: label,
    });

    await expect(administrator.call(`${path}/approve`, 'POST', record)).resolves.toMatchObject(unavailable);

    await resource.db
      .update(memberships)
      .set({ revokedAt: new Date() })
      .where(eq(memberships.householdId, householdId));

    await expect(administrator.call(`${path}/origin`)).resolves.toMatchObject({
      status: 200,
      body: { memberId: householdId },
    });
  }

  await expect(recipient.call(`${room.path}/devices`)).resolves.toMatchObject(denied);

  await expect(recipient.call(room.access)).resolves.toMatchObject(denied);

  await expect(
    administrator.call(`${path}/approve`, 'POST', { ...record, signature: 'A'.repeat(86) }),
  ).resolves.toMatchObject({
    status: 400,
  });

  await expect(recipient.call(`${room.path}/devices/${device.id}/delivery`)).resolves.toMatchObject(denied);

  vaultNotice.mockRejectedValueOnce(new Error('synthetic notification failure'));
  pairingNotice.mockRejectedValueOnce(new Error('synthetic notification failure'));

  await expect(administrator.call(`${path}/approve`, 'POST', record)).resolves.toMatchObject({ status: 200 });

  await expect(recipient.call(`${room.path}/devices/${device.id}/delivery`)).resolves.toMatchObject({
    status: 200,
    body: record,
  });

  await expect(enroll(recipient, { step: 'preview' })).resolves.toMatchObject(unavailable);

  await expect(administrator.call(`${path}/approve`, 'POST', record)).resolves.toMatchObject(unavailable);

  const roster = await recipient.call(room.access);
  const directory = householdDirectorySchema.parse(roster.body);

  expect(directory.role).toBe('member');
  expect(directory.invites).toEqual([]);

  return { device, proof };
}
