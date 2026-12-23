import { createDecipheriv, randomBytes } from 'node:crypto';

import {
  householdDirectorySchema,
  householdLedgerObjectId,
  householdParticipantsBody,
  householdRemovalSchema,
} from '@nive/household/access';
import { authSchema, persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  createOperationId,
  dataAad,
  exampleVaultWorkspacePageSchema,
  exampleWorkspaceTargetSchema,
  syncHeadSchema,
  syncReadBody,
  syncWatchBody,
} from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { recoveryCopyFixture } from './support/recovery';
import { denied, household, invite, inviteEmail, unavailable, joinHousehold, fresh } from './support/household';
import { authRuntime, enableBackupObjects, resource, vaultNotice } from './support/persistence';
import {
  authorize,
  boot,
  bootstrapBody,
  deliver,
  digest,
  identity,
  membershipHead,
  prove,
  push,
  request,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

const pin = { cursor: 0, checkpoint: null } as const;

it('conceals whether an email exists and denies wrong, expired, revoked and pending invitations', async () => {
  const room = await household();
  const { owner, member, outsider, access, path } = room;
  const unknown = await invite(room);
  const known = await invite(room, member.actor.principal.email!);
  const [row] = await resource.db
    .select()
    .from(vaultSchema.householdInvites)
    .where(eq(vaultSchema.householdInvites.id, known.id));

  expect(row?.digest).toBe(digest(known.secret));

  await expect(known.enroll(outsider, { step: 'preview' })).resolves.toMatchObject(unavailable);

  await expect(unknown.enroll(member, { step: 'preview' })).resolves.toMatchObject(unavailable);

  await expect(known.enroll(member, { step: 'preview' })).resolves.toMatchObject({
    status: 200,
    body: { label: null },
  });

  await expect(member.call(`${path}/devices`)).resolves.toMatchObject(denied);

  await expect(member.call(access)).resolves.toMatchObject(denied);

  await resource.db
    .update(vaultSchema.householdInvites)
    .set({ expiresAt: new Date(0) })
    .where(eq(vaultSchema.householdInvites.id, known.id));

  await expect(known.enroll(member, { step: 'preview' })).resolves.toMatchObject(unavailable);

  const revoked = await invite(room, member.actor.principal.email!);

  await expect(owner.call(revoked.path, 'DELETE')).resolves.toMatchObject({ status: 200 });

  await expect(owner.call(revoked.path, 'DELETE')).resolves.toMatchObject(unavailable);

  await expect(revoked.enroll(member, { step: 'preview' })).resolves.toMatchObject(unavailable);
});

it('enforces Household roles, freezes before rotation and isolates Personal', async () => {
  const room = await household();
  const { owner, member, outsider, signer, first, target, access, path } = room;
  const createdPersonal = await owner.call('/vault/workspaces/setup', 'POST', {});
  const personal = exampleWorkspaceTargetSchema.parse(createdPersonal.body);
  const personalDevice = identity();
  const personalProof = await boot({ ...room, target: personal }, personalDevice);
  const personalPath = vaultBase(personal);

  const added = await joinHousehold(room, member);

  const unexpected = identity(added.device.encryption);
  const uninvited = await request(member, target, unexpected);
  const originalHead = await membershipHead(owner, target);
  const uninvitedApproval = await transition(signer, originalHead, {
    kind: 'approve',
    memberKind: 'device',
    proof: uninvited,
    delivery: deliver(uninvited),
  });
  const unsafeRevoke = await transition(signer, originalHead, { kind: 'revoke', deviceIds: [added.device.id] });

  await expect(owner.call(`${path}/devices/approve`, 'POST', uninvitedApproval)).resolves.toMatchObject(denied);

  await expect(owner.call(`${path}/devices/revoke`, 'POST', unsafeRevoke)).resolves.toMatchObject(denied);

  const roster = await owner.call(access);
  const directory = householdDirectorySchema.parse(roster.body);
  const memberId = directory.members.find(({ role }) => role === 'member')!.id;
  const ownerId = directory.members.find(({ role }) => role === 'owner')!.id;

  expect(directory.self).toBe(ownerId);

  await expect(member.call(access)).resolves.toMatchObject({ status: 200, body: { self: memberId } });

  const participantsPath = `${access}/participants`;
  const participantProof = (csrf: string) => ({
    authorization: authorize(added.device, originalHead.key, originalHead.pin.epoch, 'sync', {
      body: householdParticipantsBody(csrf),
      operationId: createOperationId(crypto),
    }),
  });

  await expect(member.call(participantsPath, 'POST', participantProof(member.browserAuth.csrf))).resolves.toMatchObject(
    { status: 200, body: [{ id: memberId, label: null }], cache: 'no-store' },
  );

  await expect(member.call(participantsPath, 'POST', participantProof(owner.browserAuth.csrf))).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_proof_invalid' },
  });

  await expect(
    outsider.call(participantsPath, 'POST', participantProof(outsider.browserAuth.csrf)),
  ).resolves.toMatchObject(denied);

  const rolePath = `${access}/members/${memberId}/role`;
  const alreadyMember = await invite(room, member.actor.principal.email!);

  await expect(
    alreadyMember.enroll(member, {
      step: 'request',
      device: { deviceId: added.device.id, keys: added.device.keys },
    }),
  ).resolves.toMatchObject(unavailable);

  await expect(member.call(`${access}/invites`, 'POST', { email: inviteEmail })).resolves.toMatchObject(denied);

  await expect(member.call(rolePath, 'POST', { role: 'co-admin' })).resolves.toMatchObject(denied);

  await expect(member.call(`${access}/members/${ownerId}/removal`)).resolves.toMatchObject(denied);

  await expect(owner.call(rolePath, 'POST', { role: 'co-admin' })).resolves.toMatchObject({ status: 200 });

  await expect(member.call(`${access}/members/${ownerId}/removal`)).resolves.toMatchObject(denied);

  await expect(
    member.call(`/vault/workspaces/${target.tenantId}/${target.scopeId}`, 'DELETE', {
      confirmScopeId: target.scopeId,
    }),
  ).resolves.toMatchObject(denied);

  await resource.db.delete(authSchema.rateLimits);

  const survivor = await joinHousehold(room, outsider, member, added.device);
  const updatedRoster = await owner.call(access);
  const withSurvivor = householdDirectorySchema.parse(updatedRoster.body);
  const survivorId = withSurvivor.members.find(({ role }) => role === 'member')!.id;

  await expect(
    member.call(`${access}/members/${survivorId}/role`, 'POST', { role: 'co-admin' }),
  ).resolves.toMatchObject(denied);

  await expect(owner.call(`${access}/members/${survivorId}/role`, 'POST', { role: 'co-admin' })).resolves.toMatchObject(
    {
      status: 409,
      body: { error: 'household_co_admin_exists' },
    },
  );

  const recoveryProofs = [];

  for (const [account, approver] of [
    [owner, signer],
    [member, added.device],
    [outsider, survivor.device],
  ] as const) {
    const recovery = identity(approver.encryption);
    const proof = await request(account, target, recovery);
    const current = await membershipHead(owner, target);
    const delivery = deliver(proof);
    const record = await transition(approver, current, {
      kind: 'approve',
      memberKind: 'recovery',
      proof,
      delivery,
    });

    const copy = recoveryCopyFixture(record, approver.keys.signing);

    const verifiedSession = await fresh(account);
    const approved = await account.call(
      `${path}/devices/approve`,
      'POST',
      { ...record, recoveryCopy: copy },
      verifiedSession,
    );

    expect(approved.status).toBe(200);

    recoveryProofs.push(proof);
  }

  const [ownerBackup, departingBackup, survivorBackup] = recoveryProofs;

  await expect(owner.call(rolePath, 'POST', { role: 'member' })).resolves.toMatchObject({ status: 200 });

  const head = await membershipHead(owner, target);
  const oldKey = Buffer.alloc(32, 7);
  const written = push(added.device, added.proof, {
    id: householdLedgerObjectId,
    epoch: head.pin.epoch,
    rawDataKey: oldKey,
  });
  const committed = await member.call(`${path}/sync/push`, 'POST', written);

  expect(committed.status).toBe(200);
  const dataHead = syncHeadSchema.parse(committed.body);

  const readBody = { protocol: 1 as const, head: pin, limit: 10 };
  const session = { id: member.actor.sessionId, user: member.actor.principal, csrf: member.browserAuth.csrf };
  const watch = authorize(added.device, head.key, head.pin.epoch, 'sync', {
    body: syncWatchBody(session.csrf),
    operationId: createOperationId(crypto),
  });

  await expect(authRuntime.realtime.watchVault(session, watch)).resolves.toEqual({
    scopeId: target.scopeId,
    keyScopeId: target.scopeId,
    domain: 'private-resources',
  });

  const stale = push(added.device, added.proof, {
    id: householdLedgerObjectId,
    revision: 2,
    head: dataHead,
    epoch: head.pin.epoch,
    rawDataKey: oldKey,
  });

  const enrollRequest = { deviceId: added.proof.deviceId, keys: added.proof.keys };

  await resource.db.delete(authSchema.rateLimits);

  const bootstrap = await bootstrapBody(signer, first);
  const memberDelivery = await member.call(`${path}/devices/${added.device.id}/delivery`);
  const revoke = await transition(signer, head, { kind: 'revoke', deviceIds: [added.device.id] });
  const personalRequest = await request(owner, personal, identity(personalDevice.encryption));

  await expect(owner.call(`${personalPath}/devices/pairing`, 'POST', personalRequest)).resolves.toMatchObject({
    status: 200,
  });

  await expect(member.call('/vault/pairing-requests')).resolves.toMatchObject({ status: 200, body: [] });

  const personalWatch = authorize(added.device, personalProof.key, 1, 'sync', {
    body: syncWatchBody(session.csrf),
    operationId: createOperationId(crypto),
  });

  await expect(authRuntime.realtime.watchVault(session, personalWatch)).rejects.toMatchObject({ status: 403 });

  const personalChecks = [
    member.call(`${personalPath}/devices`),
    member.call(`${personalPath}/devices/${personalDevice.id}/delivery`),
    member.call(`${personalPath}/devices/request`, 'POST', enrollRequest),
    member.call(`${personalPath}/devices/bootstrap`, 'POST', bootstrap),
    member.call(`${personalPath}/devices/approve`, 'POST', memberDelivery.body),
    member.call(`${personalPath}/devices/revoke`, 'POST', revoke),
    member.call(`${personalPath}/devices/pairing`, 'POST', personalProof),
    member.call(`${personalPath}/devices/pairing/${personalProof.requestId}`),
    member.call(`${personalPath}/devices/pairing/${personalProof.requestId}`, 'DELETE'),
    member.call(`${personalPath}/devices/pairing/${personalProof.requestId}/code`),
    member.call(`${personalPath}/devices/pairing/${personalProof.requestId}/code`, 'POST', {
      step: 'r1',
      r1: Buffer.alloc(96, 1).toString('base64url'),
    }),
    member.call(`${personalPath}/maintenance`, 'POST', { limit: 1 }),
    member.call(`${personalPath}/sync/push`, 'POST', written),
    member.call(`${personalPath}/sync/pull`, 'POST', readBody),
    member.call(`/vault/workspaces/${personal.tenantId}/${personal.scopeId}`, 'DELETE', {
      confirmScopeId: personal.scopeId,
    }),
  ];

  const personalResults = await Promise.all(personalChecks);

  for (const result of personalResults) {
    expect(result).toMatchObject(denied);
  }

  const memberWorkspaces = await member.call('/vault/workspaces');
  const visible = exampleVaultWorkspacePageSchema.parse(memberWorkspaces.body);

  expect(visible.items.map(({ scopeId }) => scopeId)).toEqual([target.scopeId]);

  await expect(
    member.call(
      `${path}/sync/push`,
      'POST',
      push(added.device, added.proof, {
        epoch: head.pin.epoch,
        head: dataHead,
      }),
    ),
  ).resolves.toMatchObject(denied);

  // Simulate an independent request window before the revocation and recovery checks.
  await resource.db.delete(authSchema.rateLimits);

  const removalPath = `${access}/members/${memberId}`;
  const removalReview = await owner.call(`${removalPath}/removal`);
  const decision = householdRemovalSchema.parse(removalReview.body);

  expect(new Set(decision.ids)).toEqual(new Set([added.device.id, departingBackup.deviceId]));

  const revoked = await transition(signer, head, { kind: 'revoke', deviceIds: decision.ids });

  const wrongMember = await transition(signer, head, { kind: 'revoke', deviceIds: [survivor.device.id] });

  await expect(owner.call(`${removalPath}/remove`, 'POST', wrongMember)).resolves.toMatchObject({
    status: 409,
    body: { error: 'device_state_conflict' },
  });

  await expect(owner.call(`${removalPath}/remove`, 'POST', revoked)).resolves.toMatchObject({
    status: 200,
    body: { phase: 'rotating' },
  });

  const copies = await resource.db
    .select()
    .from(vaultSchema.recoveryCopies)
    .where(eq(vaultSchema.recoveryCopies.scopeId, target.scopeId));

  expect(new Set(copies.map(({ deviceId }) => deviceId))).toEqual(
    new Set([ownerBackup.deviceId, survivorBackup.deviceId]),
  );

  expect(vaultNotice).toHaveBeenCalledWith(target.scopeId, 'private-resources', 0);

  await expect(owner.call(`${access}/invites`, 'POST', { email: inviteEmail })).resolves.toMatchObject({
    status: 409,
    body: { error: 'rotation_required' },
  });

  await expect(alreadyMember.enroll(member, { step: 'preview' })).resolves.toMatchObject(unavailable);

  await expect(
    owner.call(participantsPath, 'POST', {
      authorization: authorize(signer, head.key, head.pin.epoch, 'sync', {
        body: householdParticipantsBody(owner.browserAuth.csrf),
        operationId: createOperationId(crypto),
      }),
    }),
  ).resolves.toMatchObject({ status: 409, body: { error: 'rotation_required' } });

  await expect(member.call(participantsPath, 'POST', participantProof(member.browserAuth.csrf))).resolves.toMatchObject(
    denied,
  );

  await expect(member.call(`${path}/sync/push`, 'POST', stale)).resolves.toMatchObject(denied);

  await expect(member.call(`${path}/devices`)).resolves.toMatchObject(denied);

  await expect(member.call(`${path}/devices/${added.device.id}/delivery`)).resolves.toMatchObject(denied);

  await expect(member.call(`${path}/sync/pull`, 'POST', readBody)).resolves.toMatchObject(denied);

  await expect(authRuntime.realtime.watchVault(session, watch)).rejects.toMatchObject({ status: 403 });

  const revokedHead = await membershipHead(owner, target);
  const survivorWrite = push(survivor.device, survivor.proof, {
    id: householdLedgerObjectId,
    revision: 2,
    head: dataHead,
    epoch: revokedHead.pin.epoch,
  });

  await expect(outsider.call(`${path}/sync/push`, 'POST', survivorWrite)).resolves.toMatchObject({
    status: 409,
    body: { error: 'rotation_required' },
  });

  const freshKey = randomBytes(32);
  const rotation = await transition(signer, revokedHead, {
    kind: 'rotate',
    deliveries: [first, survivor.proof, ownerBackup, survivorBackup].map((proof) => deliver(proof, 2, freshKey)),
  });

  await expect(member.call(`${personalPath}/devices/rotate`, 'POST', rotation)).resolves.toMatchObject(denied);

  await expect(owner.call(`${path}/devices/rotate`, 'POST', rotation)).resolves.toMatchObject({
    status: 200,
    body: { generation: 2 },
  });

  await expect(outsider.call(`${path}/sync/push`, 'POST', survivorWrite)).resolves.toMatchObject({ status: 409 });

  const next = push(survivor.device, survivor.proof, {
    id: householdLedgerObjectId,
    revision: 2,
    head: dataHead,
    epoch: rotation.payload.epoch,
    generation: 2,
    rawDataKey: freshKey,
  });

  await expect(outsider.call(`${path}/sync/push`, 'POST', next)).resolves.toMatchObject({ status: 200 });

  const body = syncReadBody(readBody, outsider.browserAuth.csrf);
  const read = authorize(survivor.device, rotation.payload.key, rotation.payload.epoch, 'sync', {
    body,
    operationId: createOperationId(crypto),
  });

  await expect(outsider.call(`${path}/sync/pull`, 'POST', { ...readBody, authorization: read })).resolves.toMatchObject(
    {
      status: 200,
      body: { events: [{ cursor: 1 }, { cursor: 2, envelope: next.envelope }] },
    },
  );

  const ciphertext = Buffer.from(next.envelope.ciphertext, 'base64url');
  const old = createDecipheriv('aes-256-gcm', oldKey, Buffer.from(next.envelope.nonce, 'base64url'));

  old.setAAD(Buffer.from(dataAad(next.envelope.context, next.envelope.version)));
  old.setAuthTag(ciphertext.subarray(-16));
  old.update(ciphertext.subarray(0, -16));
  expect(() => old.final()).toThrow();
}, 60_000);

it('binds the challenge and relay slots to the invited device and reviewing administrator', async () => {
  const room = await household();
  const { owner, member, outsider, path, target, signer } = room;
  const { enroll, path: invitation } = await invite(room, member.actor.principal.email!);
  const device = identity();
  const enrolledDevice = { deviceId: device.id, keys: device.keys };
  const requested = await enroll(member, { step: 'request', device: enrolledDevice });
  const proof = prove(device, requested.body);
  const requestId = proof.requestId;
  const r1 = { step: 'r1', r1: Buffer.alloc(96, 1).toString('base64url') };
  const r2 = { step: 'r2', r2: Buffer.alloc(64, 3).toString('base64url') };
  const head = await membershipHead(owner, target);
  const a1 = {
    step: 'a1',
    a1: {
      loginResponse: Buffer.alloc(320, 2).toString('base64url'),
      signer: { deviceId: signer.id, signing: signer.keys.signing, membership: head.pin },
    },
  };
  const send = (message?: object) => enroll(member, { step: 'code', requestId, message });
  const review = (message?: object) => owner.call(`${invitation}/code`, 'POST', { message });
  const conflict = { status: 409, body: { error: 'device_state_conflict' } };

  await expect(enroll(outsider, { step: 'request', device: enrolledDevice })).resolves.toMatchObject(unavailable);

  await expect(enroll(member, { step: 'request', device: enrolledDevice })).resolves.toMatchObject(conflict);

  await expect(send(r1)).resolves.toMatchObject(unavailable);

  await expect(
    enroll(member, { step: 'publish', proof: { ...proof, challenge: digest('different challenge') } }),
  ).resolves.toMatchObject({ status: 400 });

  await expect(enroll(member, { step: 'publish', proof })).resolves.toMatchObject({ status: 200 });

  const initialRoster = await owner.call(room.access);

  expect(householdDirectorySchema.parse(initialRoster.body).invites[0].enrollmentReady).toBe(false);

  await expect(enroll(member, { step: 'publish', proof })).resolves.toMatchObject({ status: 400 });

  await expect(review()).resolves.toMatchObject({ status: 200, body: { r1: null, a1: null, r2: null } });

  await expect(review(a1)).resolves.toMatchObject(conflict);

  await expect(review(r1)).resolves.toMatchObject(denied);

  await expect(send(a1)).resolves.toMatchObject(denied);

  await expect(send(r2)).resolves.toMatchObject(conflict);

  await expect(send(r1)).resolves.toMatchObject({ status: 200 });

  const reviewRoster = await owner.call(room.access);

  expect(householdDirectorySchema.parse(reviewRoster.body).invites[0].enrollmentReady).toBe(true);

  await expect(send(r1)).resolves.toMatchObject(conflict);

  await expect(
    review({
      ...a1,
      a1: {
        ...a1.a1,
        signer: { ...a1.a1.signer, membership: { ...head.pin, checkpoint: digest('unrelated checkpoint') } },
      },
    }),
  ).resolves.toMatchObject(conflict);

  const reviewingDevice = eq(vaultSchema.keyDevices.id, signer.id);

  await resource.db.update(vaultSchema.keyDevices).set({ localAgent: true }).where(reviewingDevice);

  await expect(review(a1)).resolves.toMatchObject({ status: 403, body: { error: 'device_approval_required' } });

  await resource.db.update(vaultSchema.keyDevices).set({ localAgent: false }).where(reviewingDevice);

  await expect(review(a1)).resolves.toMatchObject({ status: 200 });

  await expect(review(a1)).resolves.toMatchObject(conflict);

  await expect(send(r2)).resolves.toMatchObject({ status: 200 });

  await expect(send(r2)).resolves.toMatchObject(conflict);

  await expect(send()).resolves.toMatchObject({ status: 200, body: { r1: r1.r1, a1: a1.a1, r2: r2.r2 } });

  await expect(enroll(member, { step: 'cancel', requestId: proof.deviceId })).resolves.toMatchObject(unavailable);

  await expect(enroll(member, { step: 'cancel', requestId })).resolves.toMatchObject({ status: 200 });

  await expect(send()).resolves.toMatchObject(unavailable);

  await expect(owner.call(`${invitation}/review`)).resolves.toMatchObject(unavailable);

  await expect(member.call(`${path}/sync/pull`, 'POST', { protocol: 1, head: pin, limit: 10 })).resolves.toMatchObject(
    denied,
  );

  const retried = await enroll(member, { step: 'request', device: enrolledDevice });
  const pending = prove(device, retried.body);

  await expect(enroll(member, { step: 'publish', proof: pending })).resolves.toMatchObject({ status: 200 });

  const spare = identity(signer.encryption);
  const spareProof = await request(owner, target, spare);
  const enrolled = await transition(signer, head, {
    kind: 'approve',
    memberKind: 'device',
    proof: spareProof,
    delivery: deliver(spareProof),
  });

  await expect(owner.call(`${path}/devices/approve`, 'POST', enrolled)).resolves.toMatchObject({ status: 200 });

  const enrolledHead = await membershipHead(owner, target);
  const revoked = await transition(signer, enrolledHead, { kind: 'revoke', deviceIds: [spare.id] });

  await expect(owner.call(`${path}/devices/revoke`, 'POST', revoked)).resolves.toMatchObject({ status: 200 });

  const rotatedHead = await membershipHead(owner, target);
  const rotation = await transition(signer, rotatedHead, { kind: 'rotate', deliveries: [deliver(room.first, 2)] });

  await expect(owner.call(`${path}/devices/rotate`, 'POST', rotation)).resolves.toMatchObject({ status: 200 });

  await expect(owner.call(`${invitation}/review`)).resolves.toMatchObject(unavailable);
});

it('rejects removal when the signed roster is missing', async () => {
  const room = await household();
  const { owner, member, access, target, signer } = room;

  await joinHousehold(room, member, owner, signer, true);

  const roster = await owner.call(access);
  const directory = householdDirectorySchema.parse(roster.body);
  const memberId = directory.members.find(({ role }) => role === 'member')!.id;

  await resource.db.delete(vaultSchema.keyMembership).where(eq(vaultSchema.keyMembership.scopeId, target.scopeId));

  await expect(owner.call(`${access}/members/${memberId}/removal`)).resolves.toMatchObject({
    status: 409,
    body: { error: 'key_scope_uninitialized' },
  });
});

it('clears legacy labels for the owner only at the committed ledger revision', async () => {
  const room = await household();
  const { owner, member, outsider, access, path, signer, target, first } = room;

  await joinHousehold(room, member);

  const pending = await invite(room);
  const roster = await owner.call(access);
  const { members } = householdDirectorySchema.parse(roster.body);
  const memberId = members.find(({ role }) => role === 'member')!.id;

  await resource.db
    .update(persistenceSchema.memberships)
    .set({ householdLabel: 'Synthetic legacy member' })
    .where(eq(persistenceSchema.memberships.householdId, memberId));

  await resource.db
    .update(vaultSchema.householdInvites)
    .set({ label: 'Synthetic legacy invite' })
    .where(eq(vaultSchema.householdInvites.id, pending.id));

  const retiredId = crypto.randomUUID();

  await resource.db.insert(persistenceSchema.memberships).values({
    tenantId: target.tenantId,
    userId: outsider.actor.principal.id,
    householdRole: 'member',
    householdId: retiredId,
    householdLabel: 'Synthetic retired member',
    revokedAt: new Date(),
  });

  await expect(owner.call(access)).resolves.toMatchObject({
    body: { retiredLabels: [{ id: retiredId, label: 'Synthetic retired member' }] },
  });

  const body = { revision: 1, members: [memberId, retiredId], invites: [pending.id] };

  await expect(member.call(`${access}/labels/clear`, 'POST', body)).resolves.toMatchObject(denied);

  await expect(owner.call(`${access}/labels/clear`, 'POST', body)).resolves.toMatchObject({
    status: 409,
    body: { error: 'revision_conflict' },
  });

  const head = await membershipHead(owner, target);
  const write = push(signer, first, { id: householdLedgerObjectId, epoch: head.pin.epoch });

  await expect(owner.call(`${path}/sync/push`, 'POST', write)).resolves.toMatchObject({ status: 200 });

  await expect(owner.call(`${access}/labels/clear`, 'POST', body)).resolves.toMatchObject({ status: 200 });

  await expect(
    owner.call(`${access}/labels/clear`, 'POST', { ...body, members: [], invites: [] }),
  ).resolves.toMatchObject({
    status: 200,
  });

  await expect(owner.call(access)).resolves.toMatchObject({
    body: {
      members: expect.arrayContaining([{ id: memberId, role: 'member', label: null }]),
      invites: [expect.objectContaining({ id: pending.id, label: null })],
    },
  });
});
