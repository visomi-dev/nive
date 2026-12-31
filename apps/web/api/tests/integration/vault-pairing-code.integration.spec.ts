import { householdDirectorySchema } from '@nive/household/access';
import { authSchema, vaultSchema } from '@visomi-stack/backend-db';
import { exampleVaultPairingListSchema, exampleWorkspaceTargetSchema } from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { base, browserSession, enableBackupObjects, fixture, pairingNotice, resource } from './support/persistence';
import { denied, household, inviteEmail, joinHousehold, type Client } from './support/household';
import { boot, deliver, identity, membershipHead, prove, request, transition, vaultBase } from './support/vault';

enableBackupObjects((objects) => objects);

it('relays pairing code messages once and in order for an active challenge in the same vault and account', async () => {
  const f = await fixture();
  const workspace = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(workspace.body);
  const devices = `${vaultBase(target)}/devices`;
  const first = identity();

  await boot({ ...f, target }, first);

  const head = await membershipHead(f.owner, target);
  const recipient = identity();
  const proof = await request(f.owner, target, recipient);
  const { proof: signature, ...challenge } = proof;
  const replacement = prove(recipient, challenge);
  const publish = (value: typeof proof) =>
    f.owner.call(`${devices}/pairing`, 'POST', value, { 'cf-ipcountry': 'MX', 'user-agent': 'Synthetic runtime' });
  const reviewOrigin = `${devices}/pairing/${proof.requestId}/origin`;
  const path = `${devices}/pairing/${proof.requestId}/code`;
  const r1 = Buffer.alloc(96, 1).toString('base64url');
  const a1 = {
    loginResponse: Buffer.alloc(320, 2).toString('base64url'),
    signer: { deviceId: first.id, signing: first.keys.signing, membership: head.pin },
  };
  const r2 = Buffer.alloc(64, 3).toString('base64url');
  const firstMessage = { step: 'r1', r1 };
  const answer = { step: 'a1', a1 };
  const finish = { step: 'r2', r2 };
  const write = (message: unknown) => f.owner.call(path, 'POST', message);

  await expect(f.owner.call(path)).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_challenge_invalid' },
  });

  await expect(write(firstMessage)).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_challenge_invalid' },
  });

  await expect(f.owner.call(reviewOrigin)).resolves.toMatchObject({ status: 404 });

  await expect(publish(proof)).resolves.toMatchObject({ status: 200, body: proof });

  await expect(f.owner.call(reviewOrigin)).resolves.toMatchObject({
    status: 200,
    body: { origin: { requestedAt: expect.any(String), country: 'MX', device: 'unknown' } },
  });

  await expect(f.outsider.call(reviewOrigin)).resolves.toMatchObject({ status: 403 });

  expect(replacement.proof).not.toBe(signature);

  await expect(publish(replacement)).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_challenge_invalid' },
  });

  await expect(publish(proof)).resolves.toMatchObject({ status: 200, body: proof });

  await expect(f.outsider.call(path)).resolves.toMatchObject({ status: 403 });

  await expect(f.outsider.call(path, 'POST', firstMessage)).resolves.toMatchObject({ status: 403 });

  const second = await f.owner.call(`${base(f.tenant)}/children`, 'POST', { kind: 'resource', objectBackup: true });
  const otherTarget = exampleWorkspaceTargetSchema.parse(second.body);

  await boot({ ...f, target: otherTarget }, first);

  await expect(
    f.owner.call(`${vaultBase(otherTarget)}/devices/pairing/${proof.requestId}/code`, 'POST', firstMessage),
  ).resolves.toMatchObject({ status: 404 });

  await expect(write(answer)).resolves.toMatchObject({ status: 409 });

  await expect(write(finish)).resolves.toMatchObject({ status: 409 });

  await expect(write({ ...firstMessage, code: '00000000' })).resolves.toMatchObject({ status: 400 });

  await expect(write({ ...firstMessage, r1: `${r1.slice(1)}=` })).resolves.toMatchObject({ status: 400 });

  await expect(write({ ...firstMessage, r1: `${r1}A` })).resolves.toMatchObject({ status: 400 });

  await expect(f.owner.call(path)).resolves.toMatchObject({ status: 200, body: { r1: null, a1: null, r2: null } });

  const concurrent = await Promise.all([write(firstMessage), write(firstMessage)]);

  expect(concurrent.map(({ status }) => status).sort()).toEqual([200, 409]);

  await expect(write(finish)).resolves.toMatchObject({ status: 409 });

  const { membership: _membership, ...signer } = a1.signer;

  await expect(write({ step: 'a1', a1: { ...a1, signer } })).resolves.toMatchObject({
    status: 400,
    body: { error: 'request_invalid' },
  });

  await expect(write(answer)).resolves.toMatchObject({ status: 200 });

  await expect(write(answer)).resolves.toMatchObject({ status: 409 });

  await expect(write(finish)).resolves.toMatchObject({ status: 200 });

  await expect(write(finish)).resolves.toMatchObject({ status: 409 });

  await expect(f.owner.call(path)).resolves.toMatchObject({ status: 200, body: { r1, a1, r2 } });

  const approval = await transition(first, head, {
    kind: 'approve',
    memberKind: 'device',
    proof,
    delivery: deliver(proof),
  });

  await expect(f.owner.call(`${devices}/approve`, 'POST', approval)).resolves.toMatchObject({
    status: 200,
  });

  await expect(f.owner.call(path)).resolves.toMatchObject({ status: 404 });

  await expect(write(finish)).resolves.toMatchObject({ status: 404 });

  const later = await request(f.owner, target, identity());
  const laterPath = `${devices}/pairing/${later.requestId}`;

  await expect(f.owner.call(`${devices}/pairing`, 'POST', later)).resolves.toMatchObject({ status: 200 });

  const registry = eq(vaultSchema.keyScopes.scopeId, target.scopeId);

  await resource.db.update(vaultSchema.keyScopes).set({ generation: 2 }).where(registry);

  await expect(f.owner.call(`${laterPath}/code`, 'POST', firstMessage)).resolves.toMatchObject({ status: 404 });

  await expect(f.owner.call(laterPath, 'DELETE')).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_challenge_invalid' },
  });

  await resource.db.update(vaultSchema.keyScopes).set({ generation: 1 }).where(registry);

  await resource.db
    .update(vaultSchema.keyChallenges)
    .set({ expiresAt: new Date(0) })
    .where(eq(vaultSchema.keyChallenges.id, later.requestId));

  await expect(f.owner.call(`${laterPath}/code`, 'POST', firstMessage)).resolves.toMatchObject({ status: 404 });

  await expect(f.owner.call(laterPath, 'DELETE')).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_challenge_invalid' },
  });

  const [unchanged] = await resource.db
    .select({ consumedAt: vaultSchema.keyChallenges.consumedAt })
    .from(vaultSchema.keyChallenges)
    .where(eq(vaultSchema.keyChallenges.id, later.requestId));

  expect(unchanged.consumedAt).toBeNull();
});

it('retires an abandoned pairing only for its owner and vault, and notifies the approver once', async () => {
  const f = await fixture();
  const setup = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(setup.body);
  const devices = `${vaultBase(target)}/devices`;
  const approver = identity();

  await boot({ ...f, target }, approver);

  const head = await membershipHead(f.owner, target);
  const proof = await request(f.owner, target, identity());
  const pairing = `${devices}/pairing/${proof.requestId}`;
  const code = `${pairing}/code`;
  const r1 = Buffer.alloc(96, 1).toString('base64url');
  const a1 = {
    loginResponse: Buffer.alloc(320, 2).toString('base64url'),
    signer: { deviceId: approver.id, signing: approver.keys.signing, membership: head.pin },
  };

  await expect(f.owner.call(`${devices}/pairing`, 'POST', proof)).resolves.toMatchObject({ status: 200 });

  await expect(f.owner.call(code, 'POST', { step: 'r1', r1 })).resolves.toMatchObject({ status: 200 });

  await expect(f.owner.call(code, 'POST', { step: 'a1', a1 })).resolves.toMatchObject({ status: 200 });

  const second = await f.owner.call(`${base(f.tenant)}/children`, 'POST', { kind: 'resource', objectBackup: true });
  const otherTarget = exampleWorkspaceTargetSchema.parse(second.body);

  await boot({ ...f, target: otherTarget }, approver);

  pairingNotice.mockClear();

  await expect(f.outsider.call(pairing, 'DELETE')).resolves.toMatchObject({ status: 403 });

  await expect(
    f.owner.call(`${vaultBase(otherTarget)}/devices/pairing/${proof.requestId}`, 'DELETE'),
  ).resolves.toMatchObject({ status: 404, body: { error: 'device_challenge_invalid' } });

  expect(pairingNotice).not.toHaveBeenCalled();

  await expect(f.owner.call(code)).resolves.toMatchObject({ status: 200, body: { r1, a1, r2: null } });

  await expect(f.owner.call(pairing, 'DELETE')).resolves.toMatchObject({ status: 200, body: { cancelled: true } });

  await expect(f.owner.call(pairing, 'DELETE')).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_challenge_invalid' },
  });

  expect(pairingNotice).toHaveBeenCalledExactlyOnceWith(proof.ownerId);

  await expect(f.owner.call(code)).resolves.toMatchObject({
    status: 404,
    body: { error: 'device_challenge_invalid' },
  });

  await expect(
    f.owner.call(code, 'POST', { step: 'r2', r2: Buffer.alloc(64, 3).toString('base64url') }),
  ).resolves.toMatchObject({ status: 404, body: { error: 'device_challenge_invalid' } });

  const approval = await transition(approver, head, {
    kind: 'approve',
    memberKind: 'device',
    proof,
    delivery: deliver(proof),
  });

  await expect(f.owner.call(`${devices}/approve`, 'POST', approval)).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_challenge_invalid' },
  });
});

it('links a member runtime only through its own browser and atomically consumes the completed exchange', async () => {
  const room = await household();
  const { owner, member, outsider, target, path, access, signer, first } = room;
  const { device: browser } = await joinHousehold(room, member);
  const asAgent = async (account: Client): Promise<Client> => {
    const principal = { ...account.actor.principal, method: 'local-agent' as const };
    const { cookie, csrf, sid } = await browserSession(principal);

    return {
      ...account,
      actor: { sessionId: sid, principal },
      call: (route, method, body) =>
        account.call(route, method, body, { cookie: `visomi.sid=${cookie}`, 'x-csrf-token': csrf }),
    };
  };
  const agent = await asAgent(member);
  const adminAgent = await asAgent(owner);
  const outsiderAgent = await asAgent(outsider);
  const memberDirectory = await member.call(access);
  const { self, members } = householdDirectorySchema.parse(memberDirectory.body);

  await expect(agent.call(`${access}/self`)).resolves.toMatchObject({
    status: 200,
    body: { role: 'member', self },
    cache: 'no-store',
  });

  await expect(adminAgent.call(`${access}/self`)).resolves.toMatchObject({
    status: 200,
    body: { role: 'owner', self: members.find(({ role }) => role === 'owner')!.id },
  });

  await expect(outsiderAgent.call(`${access}/self`)).resolves.toMatchObject(denied);

  await expect(agent.call(access)).resolves.toMatchObject({ status: 403 });

  const pending = await outsider.call('/vault/workspaces/setup', 'POST', { kind: 'family' });
  const uninitialized = exampleWorkspaceTargetSchema.parse(pending.body);

  await expect(
    outsiderAgent.call(`${vaultBase(uninitialized)}/devices/request`, 'POST', {
      deviceId: browser.id,
      keys: browser.keys,
    }),
  ).resolves.toMatchObject(denied);

  const personalSetup = await member.call('/vault/workspaces/setup', 'POST', {});
  const personal = exampleWorkspaceTargetSchema.parse(personalSetup.body);

  await boot({ ...room, owner: member, target: personal }, browser);

  await resource.db.delete(authSchema.rateLimits);

  const devices = `${path}/devices`;
  const head = await membershipHead(member, target);
  const runtime = identity(browser.encryption);
  const proof = await request(agent, target, runtime);
  const review = `${devices}/pairing/${proof.requestId}`;
  const relay = `${review}/code`;
  const r1 = { step: 'r1', r1: Buffer.alloc(96, 1).toString('base64url') };
  const r2 = { step: 'r2', r2: Buffer.alloc(64, 3).toString('base64url') };
  const answer = {
    step: 'a1',
    a1: {
      loginResponse: Buffer.alloc(320, 2).toString('base64url'),
      signer: { deviceId: browser.id, signing: browser.keys.signing, membership: head.pin },
    },
  };
  const change = { kind: 'approve', memberKind: 'device', proof, delivery: deliver(proof) } as const;
  const approval = await transition(browser, head, change);
  const ownerApproval = await transition(signer, head, change);
  const badChallenge = { status: 400, body: { error: 'device_challenge_invalid' } };
  const browserOnly = { status: 403, body: { error: 'permission_denied' } };

  await expect(member.call(`${devices}/approve`, 'POST', approval)).resolves.toMatchObject(badChallenge);

  await expect(agent.call(`${devices}/pairing`, 'POST', proof)).resolves.toMatchObject({ status: 200 });

  const inbox = await member.call('/vault/pairing-requests');

  expect(exampleVaultPairingListSchema.parse(inbox.body)).toContainEqual(
    expect.objectContaining({ ...target, kind: 'family', requestId: proof.requestId }),
  );

  const root = vaultBase({ tenantId: target.tenantId, scopeId: target.tenantId });

  await expect(owner.call(`${root}/devices/pairing/${proof.requestId}`)).resolves.toMatchObject(denied);

  await expect(owner.call(review)).resolves.toMatchObject({ status: 404 });

  await expect(owner.call(relay, 'POST', answer)).resolves.toMatchObject({ status: 404 });

  await expect(owner.call(`${devices}/approve`, 'POST', ownerApproval)).resolves.toMatchObject(denied);

  await expect(member.call(`${vaultBase(personal)}/devices/pairing/${proof.requestId}`)).resolves.toMatchObject({
    status: 404,
  });

  await expect(member.call(`${vaultBase(personal)}/devices/approve`, 'POST', approval)).resolves.toMatchObject(
    badChallenge,
  );

  await expect(agent.call(relay, 'POST', r1)).resolves.toMatchObject({ status: 200 });

  await expect(agent.call(relay, 'POST', answer)).resolves.toMatchObject(browserOnly);

  await expect(
    member.call(relay, 'POST', {
      ...answer,
      a1: { ...answer.a1, signer: { ...answer.a1.signer, deviceId: signer.id, signing: signer.keys.signing } },
    }),
  ).resolves.toMatchObject({ status: 403, body: { error: 'device_approval_required' } });

  await expect(
    member.call(relay, 'POST', {
      ...answer,
      a1: { ...answer.a1, signer: { ...answer.a1.signer, membership: { ...head.pin, epoch: head.pin.epoch - 1 } } },
    }),
  ).resolves.toMatchObject({ status: 409, body: { error: 'device_state_conflict' } });

  await expect(member.call(review)).resolves.toMatchObject({ status: 200, body: proof });

  await expect(member.call(relay, 'POST', answer)).resolves.toMatchObject({ status: 200 });

  await expect(member.call(`${devices}/approve`, 'POST', approval)).resolves.toMatchObject(badChallenge);

  await expect(agent.call(relay, 'POST', r2)).resolves.toMatchObject({ status: 200 });

  await expect(agent.call(`${devices}/approve`, 'POST', approval)).resolves.toMatchObject(browserOnly);

  await expect(
    member.call(`${devices}/approve`, 'POST', { ...approval, signature: 'A'.repeat(86) }),
  ).resolves.toMatchObject({
    status: 400,
  });

  const approved = await Promise.all([
    member.call(`${devices}/approve`, 'POST', approval),
    member.call(`${devices}/approve`, 'POST', approval),
  ]);

  expect(approved.map(({ status }) => status).sort()).toEqual([200, 400]);

  await expect(agent.call(`${devices}/${runtime.id}/delivery`)).resolves.toMatchObject({ status: 200, body: approval });

  const registered = await member.call(devices);

  expect(registered.body).toMatchObject({
    devices: expect.arrayContaining([
      {
        ...proof.keys,
        id: runtime.id,
        ownerId: proof.ownerId,
        localAgent: true,
        revokedAt: null,
        removalRequested: false,
        approvedAt: expect.any(String),
      },
    ]),
  });

  await resource.db.delete(authSchema.rateLimits);

  const after = await membershipHead(member, target);
  const unpaired = await request(member, target, identity(runtime.encryption));
  const unpairedApproval = await transition(browser, after, {
    ...change,
    proof: unpaired,
    delivery: deliver(unpaired),
  });

  await expect(member.call(`${devices}/approve`, 'POST', unpairedApproval)).resolves.toMatchObject(denied);

  const expired = await request(agent, target, identity(runtime.encryption));
  const expiredApproval = await transition(browser, after, { ...change, proof: expired, delivery: deliver(expired) });
  const expiredRelay = `${devices}/pairing/${expired.requestId}/code`;

  await expect(agent.call(`${devices}/pairing`, 'POST', expired)).resolves.toMatchObject({ status: 200 });

  await expect(agent.call(expiredRelay, 'POST', r1)).resolves.toMatchObject({ status: 200 });

  await expect(
    member.call(expiredRelay, 'POST', {
      ...answer,
      a1: { ...answer.a1, signer: { ...answer.a1.signer, membership: after.pin } },
    }),
  ).resolves.toMatchObject({ status: 200 });

  await expect(agent.call(expiredRelay, 'POST', r2)).resolves.toMatchObject({ status: 200 });

  await resource.db
    .update(vaultSchema.keyChallenges)
    .set({ expiresAt: new Date(0) })
    .where(eq(vaultSchema.keyChallenges.id, expired.requestId));

  await expect(member.call(`${devices}/approve`, 'POST', expiredApproval)).resolves.toMatchObject(badChallenge);

  const cancelled = await request(agent, target, identity(runtime.encryption));

  await expect(agent.call(`${devices}/pairing`, 'POST', cancelled)).resolves.toMatchObject({ status: 200 });

  await expect(agent.call(`${devices}/pairing/${cancelled.requestId}`, 'DELETE')).resolves.toMatchObject({
    status: 200,
  });

  await expect(member.call(`${devices}/pairing/${cancelled.requestId}`)).resolves.toMatchObject({ status: 404 });

  const reply = await owner.call(access);
  const directory = householdDirectorySchema.parse(reply.body);
  const memberId = directory.members.find(({ role }) => role === 'member')!.id;
  const remove = await transition(signer, after, { kind: 'revoke', deviceIds: [browser.id, runtime.id] });
  const rotate = await transition(signer, after, { kind: 'rotate', deliveries: [deliver(first, 2)] });

  await expect(adminAgent.call(access)).resolves.toMatchObject(browserOnly);

  await expect(adminAgent.call(`${access}/invites`, 'POST', { email: inviteEmail })).resolves.toMatchObject(
    browserOnly,
  );

  await expect(adminAgent.call(`${access}/members/${memberId}/remove`, 'POST', remove)).resolves.toMatchObject(
    browserOnly,
  );

  await expect(adminAgent.call(`${devices}/revoke`, 'POST', remove)).resolves.toMatchObject(browserOnly);

  await expect(adminAgent.call(`${devices}/rotate`, 'POST', rotate)).resolves.toMatchObject(browserOnly);

  await expect(adminAgent.call(`${path}/maintenance`, 'POST', { limit: 1 })).resolves.toMatchObject(browserOnly);

  await expect(
    adminAgent.call(`/vault/workspaces/${target.tenantId}/${target.scopeId}`, 'DELETE', {
      confirmScopeId: target.scopeId,
    }),
  ).resolves.toMatchObject(browserOnly);

  await expect(owner.call(`${access}/members/${memberId}/remove`, 'POST', remove)).resolves.toMatchObject({
    status: 200,
  });

  await expect(agent.call(`${devices}/${runtime.id}/delivery`)).resolves.toMatchObject(denied);
});
