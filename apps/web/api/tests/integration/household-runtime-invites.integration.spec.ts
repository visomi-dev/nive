import { randomUUID } from 'node:crypto';

import {
  householdDirectorySchema,
  householdInviteLimit,
  runtimeHouseholdInvitesBody,
  runtimeHouseholdInvitesPath,
  runtimeHouseholdInvitesResponseSchema,
  runtimeHouseholdInvitesVersion as version,
  type RuntimeHouseholdInviteCommand,
} from '@nive/household/access';
import { vaultSchema } from '@visomi-stack/backend-db';
import { syncReadBody } from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import {
  denied,
  household,
  invite,
  joinHousehold,
  unavailable,
  type Client,
  type Household,
} from './support/household';
import { browserSession, enableBackupObjects, resource } from './support/persistence';
import { authorize, identity, membershipHead, transition, type Identity } from './support/vault';

enableBackupObjects((objects) => objects);

const list = { action: 'list' } as const;
const forbidden = { status: 403, body: { error: 'permission_denied' } };

async function agent(room: Household, client: Client, device: Identity) {
  const { cookie, csrf } = await browserSession({ ...client.actor.principal, method: 'local-agent' });
  const headers = { cookie: `visomi.sid=${cookie}`, 'x-csrf-token': csrf };
  const { key, pin } = await membershipHead(room.owner, room.target);
  const sign = (body: unknown, signer = device) => authorize(signer, key, pin.epoch, 'sync', { body });
  const signed = (command: RuntimeHouseholdInviteCommand, token: string = csrf, signer = device) => ({
    version,
    command,
    authorization: sign(runtimeHouseholdInvitesBody(version, command, token), signer),
  });
  const call: Client['call'] = (path, method, body, extra) => client.call(path, method, body, { ...headers, ...extra });
  const path = room.path + runtimeHouseholdInvitesPath;
  const recognize = async () => {
    const pull = { protocol: 2 as const, head: { cursor: 0, checkpoint: null }, limit: 25 };

    await expect(
      call(`${room.path}/sync/pull`, 'POST', { ...pull, authorization: sign(syncReadBody(pull, csrf)) }),
    ).resolves.toMatchObject({ status: 200 });
  };

  return {
    call,
    path,
    recognize,
    signed,
    manage: (command: RuntimeHouseholdInviteCommand) => call(path, 'POST', signed(command)),
  };
}

it('limits invitation administration to an approved local agent and keeps browser routes closed', async () => {
  const room = await household();
  const { owner, signer, access } = room;
  const runtime = await agent(room, owner, signer);
  const invitation = await invite(room);
  const create = { action: 'create', email: 'demo-person@example.test' } as const;
  const unapproved = { status: 403, body: { error: 'device_approval_required' } };

  await expect(owner.call(runtime.path, 'POST', runtime.signed(list))).resolves.toMatchObject(forbidden);

  await expect(runtime.manage(list)).resolves.toMatchObject(unapproved);

  await runtime.recognize();

  await expect(runtime.call(runtime.path, 'POST', runtime.signed(list, undefined, identity()))).resolves.toMatchObject(
    unapproved,
  );

  const head = await membershipHead(owner, room.target);
  const record = await transition(signer, head, { kind: 'revoke', deviceIds: [signer.id] });

  for (const [path, method, body] of [
    [access, 'GET', undefined],
    [`${access}/invites`, 'POST', { email: create.email }],
    [invitation.path, 'DELETE', undefined],
    [`${invitation.path}/review`, 'GET', undefined],
    [`${invitation.path}/origin`, 'GET', undefined],
    [`${invitation.path}/approve`, 'POST', record],
    [`${access}/members/${invitation.id}/remove`, 'POST', record],
    [`${invitation.path}/code`, 'POST', {}],
    [`${invitation.path}/enrollment`, 'POST', { step: 'preview', secret: invitation.secret }],
    [`${access}/members/${invitation.id}/role`, 'POST', { role: 'co-admin' }],
    [`${access}/members/${invitation.id}/removal`, 'GET', undefined],
  ] as const) {
    await expect(runtime.call(path, method, body)).resolves.toMatchObject(forbidden);
  }

  const wrongCsrf = await runtime.call(runtime.path, 'POST', runtime.signed(create), { 'x-csrf-token': 'wrong' });

  expect(wrongCsrf.status).toBe(403);

  for (const body of [
    runtime.signed(create, 'wrong'),
    { ...runtime.signed(create), command: { ...create, email: 'other-person@example.test' } },
  ]) {
    await expect(runtime.call(runtime.path, 'POST', body)).resolves.toMatchObject({
      status: 400,
      body: { error: 'device_proof_invalid' },
    });
  }

  await expect(runtime.call(runtime.path, 'POST', { ...runtime.signed(list), version: 2 })).resolves.toMatchObject({
    status: 400,
  });

  await resource.db
    .update(vaultSchema.keyScopes)
    .set({ phase: 'rotating' })
    .where(eq(vaultSchema.keyScopes.scopeId, room.target.scopeId));

  await expect(runtime.manage(list)).resolves.toMatchObject({
    status: 409,
    body: { error: 'rotation_required' },
  });
});

it('shares invitation rules with the browser and checks the reviewed invitation when cancelling', async () => {
  const room = await household();
  const runtime = await agent(room, room.owner, room.signer);
  const email = room.member.actor.principal.email!;
  const now = Date.now();

  await runtime.recognize();

  const create = await runtime.manage({ action: 'create', email });
  const created = runtimeHouseholdInvitesResponseSchema.parse(create.body);

  expect(create).toMatchObject({ status: 200, cache: 'no-store' });

  if (created.action !== 'create') {
    throw new Error('Expected a created invitation');
  }

  const listed = await runtime.manage(list);
  const before = runtimeHouseholdInvitesResponseSchema.parse(listed.body);

  if (before.action !== 'list') {
    throw new Error('Expected pending invitations');
  }

  const [{ id, expiresAt, requested }] = before.invites;

  expect(id).toBe(created.id);
  expect(requested).toBe(false);
  expect(Date.parse(expiresAt)).toBeGreaterThanOrEqual(now + 7 * 86_400_000);

  const invitePath = `${room.access}/invites/${id}`;
  const device = identity();

  await expect(
    room.member.call(`${invitePath}/enrollment`, 'POST', {
      step: 'request',
      secret: created.secret,
      device: { deviceId: device.id, keys: device.keys },
    }),
  ).resolves.toMatchObject({ status: 200 });

  await expect(runtime.manage(list)).resolves.toMatchObject({
    status: 200,
    body: { version, action: 'list', invites: [{ id, expiresAt, requested: true }] },
  });

  await expect(runtime.manage({ action: 'cancel', id, expected: { expiresAt, requested } })).resolves.toMatchObject({
    status: 409,
    body: { error: 'plan_changed' },
  });

  await expect(
    runtime.manage({ action: 'cancel', id, expected: { expiresAt, requested: true } }),
  ).resolves.toMatchObject({
    status: 200,
    body: { version, action: 'cancel', changed: true },
  });

  await expect(runtime.manage({ action: 'cancel', id })).resolves.toMatchObject(unavailable);

  const expires = await invite(room);

  await resource.db
    .update(vaultSchema.householdInvites)
    .set({ expiresAt: new Date(0) })
    .where(eq(vaultSchema.householdInvites.id, expires.id));

  await expect(runtime.manage({ action: 'cancel', id: expires.id })).resolves.toMatchObject(unavailable);

  await expect(runtime.manage(list)).resolves.toMatchObject({ body: { invites: [] } });

  await resource.db.insert(vaultSchema.householdInvites).values(
    Array.from({ length: householdInviteLimit }, () => ({
      ...room.target,
      id: randomUUID(),
      digest: 'A'.repeat(43),
      email,
      expiresAt: new Date(now + 60_000),
    })),
  );

  await expect(runtime.manage({ action: 'create', email })).resolves.toMatchObject({
    status: 429,
    body: { error: 'household_invite_quota' },
  });
});

it('reports a reviewed invitation as unavailable after it was cancelled in the browser', async () => {
  const room = await household();
  const runtime = await agent(room, room.owner, room.signer);
  const invitation = await invite(room);

  await runtime.recognize();

  const listed = await runtime.manage(list);
  const pending = runtimeHouseholdInvitesResponseSchema.parse(listed.body);

  if (pending.action !== 'list') {
    throw new Error('Expected pending invitations');
  }

  const [{ id, ...expected }] = pending.invites;

  expect(id).toBe(invitation.id);

  await expect(room.owner.call(invitation.path, 'DELETE')).resolves.toMatchObject({ status: 200 });

  await expect(runtime.manage({ action: 'cancel', id, expected })).resolves.toMatchObject(unavailable);
});

it('rejects member roles and foreign Households, and lets co-admins manage invitations', async () => {
  const room = await household();
  const foreign = await household();
  const { member, owner } = room;
  const { device } = await joinHousehold(room, member);
  const runtime = await agent(room, member, device);
  const ownerRuntime = await agent(room, owner, room.signer);

  await runtime.recognize();

  await ownerRuntime.recognize();

  await expect(runtime.manage(list)).resolves.toMatchObject(denied);

  await expect(
    ownerRuntime.call(foreign.path + runtimeHouseholdInvitesPath, 'POST', ownerRuntime.signed(list)),
  ).resolves.toMatchObject(denied);

  const roster = await owner.call(room.access);
  const directory = householdDirectorySchema.parse(roster.body);
  const joining = directory.members.find(({ role }) => role === 'member');

  await expect(
    owner.call(`${room.access}/members/${joining?.id}/role`, 'POST', { role: 'co-admin' }),
  ).resolves.toMatchObject({ status: 200 });

  await expect(runtime.manage(list)).resolves.toMatchObject({ status: 200, body: { invites: [] } });
});
