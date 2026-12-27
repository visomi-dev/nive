import { randomBytes, randomUUID } from 'node:crypto';

import { householdDirectorySchema, householdRemovalSchema } from '@nive/household/access';
import { authSchema, vaultSchema } from '@visomi-stack/backend-db';
import { AuthMail } from '@visomi-stack/backend-shared';
import { verifyMembershipRecord } from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { ChangeProof } from '../../src/auth/change-proof/service';
import { authService } from '../support/injection';
import { replacementVaults, requireReplacementBackup, type ReplacementPinScope } from '../../src/db/passkey-removal';
import { membershipCrypto } from '../../src/db/device-proof';

import { denied, household, joinHousehold, fresh } from './support/household';
import { authRuntime, browserSession, enableBackupObjects, origin, resource } from './support/persistence';
import { recoveryCopyFixture } from './support/recovery';
import { boot, deliver, identity, membershipHead, prove, request, transition } from './support/vault';

enableBackupObjects((objects) => objects);

it.each(['owner', 'co-admin', 'member'] as const)(
  'limits %s Household recovery to an enrolled browser and recent same-account recovery',
  async (role) => {
    const room = await household();
    const { owner, member, target, access, path } = room;
    const account = role === 'owner' ? owner : member;
    const joined = await (role === 'owner' ? undefined : joinHousehold(room, member));
    const device = joined?.device ?? room.signer;

    if (role === 'co-admin') {
      const response = await owner.call(access);
      const directory = householdDirectorySchema.parse(response.body);
      const memberId = directory.members.find((entry) => entry.role === 'member')!.id;

      await expect(owner.call(`${access}/members/${memberId}/role`, 'POST', { role })).resolves.toMatchObject({
        status: 200,
      });
    }

    const principal = account.actor.principal;
    const authHeaders = async (method: 'password' | 'local-agent', authenticatedAt = Date.now()) => {
      const session = await browserSession({ ...principal, method, authenticatedAt, secondFactor: 'email' });

      return { cookie: `visomi.sid=${session.cookie}`, 'x-csrf-token': session.csrf };
    };
    const runtime = await authHeaders('local-agent');
    const freshHeaders = await authHeaders('password');
    const old = await authHeaders('password', Date.now() - 3_600_000);
    const approve = `${path}/devices/approve`;
    const recovery = identity(device.encryption);
    const backupRequest = { deviceId: recovery.id, keys: recovery.keys, recovery: true };
    const challenge = `${path}/devices/request`;

    await expect(account.call(challenge, 'POST', backupRequest, old)).resolves.toMatchObject({
      status: 401,
      body: { error: 'reauthentication_required' },
    });

    const requestResult = await account.call(challenge, 'POST', backupRequest, freshHeaders);

    expect(requestResult.status).toBe(200);

    const proof = prove(recovery, requestResult.body);
    const before = await membershipHead(owner, target);
    const record = await transition(device, before, {
      kind: 'approve',
      memberKind: 'recovery',
      proof,
      delivery: deliver(proof),
    });
    const recoveryCopy = recoveryCopyFixture(record, device.keys.signing);

    await expect(account.call(approve, 'POST', { ...record, recoveryCopy }, runtime)).resolves.toMatchObject({
      status: 403,
    });

    if (role === 'member') {
      await expect(account.call(approve, 'POST', record)).resolves.toMatchObject(denied);

      const foreignSigner = await transition(room.signer, before, {
        kind: 'approve',
        memberKind: 'recovery',
        proof,
        delivery: deliver(proof),
      });

      await expect(
        account.call(approve, 'POST', {
          ...foreignSigner,
          recoveryCopy: recoveryCopyFixture(foreignSigner, room.signer.keys.signing),
        }),
      ).resolves.toMatchObject(denied);
    }

    await expect(account.call(approve, 'POST', { ...record, recoveryCopy }, old)).resolves.toMatchObject({
      status: 401,
      body: { error: 'reauthentication_required' },
    });

    await resource.db
      .update(vaultSchema.keyDevices)
      .set({ localAgent: true })
      .where(eq(vaultSchema.keyDevices.id, device.id));

    await expect(account.call(approve, 'POST', { ...record, recoveryCopy }, freshHeaders)).resolves.toMatchObject({
      status: 403,
      body: { error: 'device_approval_required' },
    });

    await resource.db
      .update(vaultSchema.keyDevices)
      .set({ localAgent: false })
      .where(eq(vaultSchema.keyDevices.id, device.id));

    await expect(account.call(approve, 'POST', { ...record, recoveryCopy }, freshHeaders)).resolves.toMatchObject({
      status: 200,
    });

    const inventory = await resource.db.transaction((tx) => replacementVaults(resource.db, tx, principal.id));

    expect(inventory).toContainEqual(expect.objectContaining({ ...target, kind: 'family', words: true }));

    const enrolled = await membershipHead(owner, target);
    const next = await request(account, target, identity());
    const replacement = await transition(recovery, enrolled, {
      kind: 'approve',
      memberKind: 'device',
      proof: next,
      delivery: deliver(next),
    });

    await expect(account.call(approve, 'POST', replacement, runtime)).resolves.toMatchObject({ status: 403 });

    await expect(account.call(approve, 'POST', replacement, old)).resolves.toMatchObject({
      status: 401,
      body: { error: 'reauthentication_required' },
    });

    const other = await request(account, target, identity(device.encryption));
    const recoveryByRecovery = await transition(recovery, enrolled, {
      kind: 'approve',
      memberKind: 'recovery',
      proof: other,
      delivery: deliver(other),
    });

    await expect(account.call(approve, 'POST', recoveryByRecovery, freshHeaders)).resolves.toMatchObject(denied);

    const priorEncryption = await request(account, target, identity(device.encryption));
    const repeatedKey = await transition(recovery, enrolled, {
      kind: 'approve',
      memberKind: 'device',
      proof: priorEncryption,
      delivery: deliver(priorEncryption),
    });

    await expect(account.call(approve, 'POST', repeatedKey, freshHeaders)).resolves.toMatchObject({
      status: 400,
      body: { error: 'device_proof_invalid' },
    });

    await expect(account.call(approve, 'POST', replacement, freshHeaders)).resolves.toMatchObject({ status: 200 });
  },
);

it.each(['removal', 'enrollment'] as const)('reconciles the Household roster when %s commits first', async (first) => {
  const room = await household();
  const { owner, member, path, target, access, signer } = room;
  const added = await joinHousehold(room, member);
  const head = await membershipHead(owner, target);
  const directory = await owner.call(access);
  const participant = householdDirectorySchema.parse(directory.body).members.find(({ role }) => role === 'member')!;
  const removalPath = `${access}/members/${participant.id}`;
  const racing = identity(added.device.encryption);
  const racingProof = await request(member, target, racing);
  const racingApproval = await transition(added.device, head, {
    kind: 'approve',
    memberKind: 'recovery',
    proof: racingProof,
    delivery: deliver(racingProof),
  });
  const racingCopy = recoveryCopyFixture(racingApproval, added.device.keys.signing);

  const review = await owner.call(`${removalPath}/removal`);
  const { ids } = householdRemovalSchema.parse(review.body);
  const revoke = await transition(signer, head, { kind: 'revoke', deviceIds: ids });

  const verifiedSession = await fresh(member);
  const enroll = () =>
    member.call(`${path}/devices/approve`, 'POST', { ...racingApproval, recoveryCopy: racingCopy }, verifiedSession);

  if (first === 'enrollment') {
    await expect(enroll()).resolves.toMatchObject({ status: 200 });

    await expect(owner.call(`${removalPath}/remove`, 'POST', revoke)).resolves.toMatchObject({
      status: 409,
      body: { error: 'device_state_conflict' },
    });

    const updated = await owner.call(`${removalPath}/removal`);

    expect(householdRemovalSchema.parse(updated.body).ids).toContain(racing.id);

    return;
  }

  await expect(owner.call(`${removalPath}/remove`, 'POST', revoke)).resolves.toMatchObject({
    status: 200,
    body: { phase: 'rotating' },
  });

  await expect(enroll()).resolves.toMatchObject(denied);
});

it('lets an administrator retire the exact old backup after its member enrolls a new copy', async () => {
  const room = await household();
  const { member, owner, path, signer, target } = room;
  const { device } = await joinHousehold(room, member);
  const enroll = async () => {
    const recovery = identity(device.encryption);
    const proof = await request(member, target, recovery);
    const head = await membershipHead(owner, target);
    const record = await transition(device, head, {
      kind: 'approve',
      memberKind: 'recovery',
      proof,
      delivery: deliver(proof),
    });

    const verifiedSession = await fresh(member);

    await expect(
      member.call(
        `${path}/devices/approve`,
        'POST',
        {
          ...record,
          recoveryCopy: recoveryCopyFixture(record, device.keys.signing),
        },
        verifiedSession,
      ),
    ).resolves.toMatchObject({ status: 200 });

    return recovery.id;
  };
  const retire = async (id: string, authenticatedAt?: number) => {
    const head = await membershipHead(owner, target);
    const revoke = await transition(signer, head, { kind: 'revoke', deviceIds: [id] });
    const after = await verifyMembershipRecord(membershipCrypto, revoke, head);
    const rotate = await transition(signer, after, {
      kind: 'rotate',
      deliveries: [...after.members.values()].map(({ challenge }) => deliver(challenge, 2)),
    });

    const verifiedSession = await fresh(owner, authenticatedAt);

    return owner.call(`${path}/devices/replace-recovery`, 'POST', { revoke, rotate }, verifiedSession);
  };
  const old = await enroll();

  await expect(retire(old)).resolves.toMatchObject({ status: 409 });

  const latest = await enroll();

  await expect(retire(latest)).resolves.toMatchObject({ status: 409 });

  await expect(retire(old, Date.now() - 3_600_000)).resolves.toMatchObject({ status: 401 });

  const verifiedSession = await fresh(member);
  const extra = identity(device.encryption);
  const challenge = { deviceId: extra.id, keys: extra.keys, recovery: true };

  await expect(member.call(`${path}/devices/request`, 'POST', challenge, verifiedSession)).resolves.toMatchObject({
    status: 409,
    body: { error: 'household_recovery_limit' },
  });

  // An older client can still request a generic device challenge. The signed approval enforces the same cap.
  const proof = await request(member, target, extra);
  const head = await membershipHead(owner, target);
  const record = await transition(device, head, {
    kind: 'approve',
    memberKind: 'recovery',
    proof,
    delivery: deliver(proof),
  });

  await expect(
    member.call(
      `${path}/devices/approve`,
      'POST',
      {
        ...record,
        recoveryCopy: recoveryCopyFixture(record, device.keys.signing),
      },
      verifiedSession,
    ),
  ).resolves.toMatchObject({ status: 409, body: { error: 'household_recovery_limit' } });

  await expect(retire(old)).resolves.toMatchObject({ status: 200, body: { generation: 2, phase: 'ready' } });

  const rotated = await membershipHead(owner, target);

  expect(rotated.members.has(old)).toBe(false);
  expect(rotated.members.has(latest)).toBe(true);
});

it('checks the 64-recipient rotation limit before issuing another Household enrollment challenge', async () => {
  const { path, owner, signer, target } = await household();

  await resource.db.insert(vaultSchema.keyDevices).values(
    Array.from({ length: 63 }, () => ({
      ...target,
      ...signer.keys,
      id: randomUUID(),
      domain: 'private-resources',
      ownerId: owner.actor.principal.id,
    })),
  );

  const device = identity(signer.encryption);

  await expect(
    owner.call(`${path}/devices/request`, 'POST', { deviceId: device.id, keys: device.keys }),
  ).resolves.toMatchObject({ status: 413, body: { error: 'device_quota' } });
});

it('lets a member revoke a lost device and its own backup together and finish rotation', async () => {
  const room = await household();
  const { member, owner, path, target, signer } = room;
  const { device } = await joinHousehold(room, member);
  const verifiedSession = await fresh(member);

  const approve = async (approver: typeof device, recipient: typeof device, memberKind: 'device' | 'recovery') => {
    const proof = await request(member, target, recipient);
    const head = await membershipHead(owner, target);
    const record = await transition(approver, head, { kind: 'approve', memberKind, proof, delivery: deliver(proof) });

    await expect(
      member.call(
        `${path}/devices/approve`,
        'POST',
        {
          ...record,
          ...(memberKind === 'recovery' && { recoveryCopy: recoveryCopyFixture(record, approver.keys.signing) }),
        },
        verifiedSession,
      ),
    ).resolves.toMatchObject({ status: 200 });
  };
  const keptBackup = identity(device.encryption);
  const secondDevice = identity();
  const lostBackup = identity(device.encryption);

  await approve(device, keptBackup, 'recovery');

  await approve(keptBackup, secondDevice, 'device');

  await approve(secondDevice, lostBackup, 'recovery');

  const head = await membershipHead(owner, target);
  const premature = await transition(device, head, {
    kind: 'rotate',
    deliveries: [...head.members.values()].map(({ challenge }) => deliver(challenge, 2)),
  });

  await expect(member.call(`${path}/devices/rotate`, 'POST', premature)).resolves.toMatchObject(denied);

  const wrongSigner = await transition(keptBackup, head, { kind: 'revoke', deviceIds: [secondDevice.id] });

  await expect(member.call(`${path}/devices/revoke`, 'POST', wrongSigner, verifiedSession)).resolves.toMatchObject(
    denied,
  );

  const revoke = await transition(device, head, { kind: 'revoke', deviceIds: [secondDevice.id, lostBackup.id] });

  await expect(member.call(`${path}/devices/revoke`, 'POST', revoke)).resolves.toMatchObject({
    status: 200,
    body: { phase: 'rotating' },
  });

  const after = await membershipHead(owner, target);
  const rotate = await transition(device, after, {
    kind: 'rotate',
    deliveries: [...after.members.values()].map(({ challenge }) => deliver(challenge, 2)),
  });

  await expect(member.call(`${path}/devices/rotate`, 'POST', rotate)).resolves.toMatchObject({
    status: 200,
    body: { generation: 2, phase: 'ready' },
  });

  const final = await membershipHead(owner, target);

  expect([...final.members.keys()]).toEqual([signer.id, device.id, keptBackup.id]);

  await expect(member.call(`${path}/recovery-copies`, 'POST', {}, verifiedSession)).resolves.toMatchObject({
    status: 200,
    body: { copies: [expect.objectContaining({ recipient: expect.objectContaining({ deviceId: keptBackup.id }) })] },
  });
});

it('checks Personal and joined Household backup independently before replacing a passkey', async () => {
  const room = await household();
  const account = room.member;

  await joinHousehold(room, account);

  const created = await account.call('/vault/workspaces/setup', 'POST', {});

  expect(created.status).toBe(200);
  const personal = { tenantId: created.body.tenantId, scopeId: created.body.scopeId };

  await boot({ ...room, owner: account, target: personal }, identity());

  const userId = account.actor.principal.id;
  const inventory = await resource.db.transaction((tx) => replacementVaults(resource.db, tx, userId));

  expect(inventory).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...personal, kind: 'personal', words: false }),
      expect.objectContaining({ ...room.target, kind: 'family', words: false }),
    ]),
  );

  const [key] = await resource.db
    .insert(authSchema.credentials)
    .values({
      id: randomUUID(),
      userId,
      credentialId: randomBytes(32).toString('base64url'),
      publicKey: Buffer.from('synthetic-public-key').toString('base64url'),
      rpId: authRuntime.config.vaultRpId,
      backupEligible: false,
      backupState: false,
      purpose: 'combined',
    })
    .returning();
  const sendProofCode = vi.fn<AuthMail['code']>().mockResolvedValue(undefined);
  const proofs = authService(ChangeProof, resource.db, authRuntime.config, [
    { provide: AuthMail, useValue: { code: sendProofCode } },
  ]);
  const browser = { sid: account.actor.sessionId, current: account.actor.principal, origin };
  const verifier = randomBytes(32).toString('base64url');
  const { operationId } = await proofs.start(
    browser,
    {
      method: 'email',
      verifier,
      intent: { action: 'remove-passkey', target: key.id },
    },
    'en',
  );

  await proofs.verify(browser, { operationId, verifier, code: sendProofCode.mock.calls[0][2] });

  await expect(
    account.call(`/vault/unlock-passkeys/${key.id}`, 'DELETE', {
      proof: { operationId, verifier },
    }),
  ).resolves.toMatchObject({ status: 409, body: { error: 'vault_backup_required' } });

  const [proof] = await resource.db.select().from(authSchema.flows).where(eq(authSchema.flows.id, operationId));

  expect(proof.consumedAt).toBeNull();

  const check = (pins: ReplacementPinScope[]) =>
    resource.db.transaction((tx) => requireReplacementBackup(resource.db, tx, userId, pins));
  const personalPin = { ...personal, generation: 1 };
  const householdPin = { ...room.target, generation: 1 };

  await expect(check([personalPin])).rejects.toMatchObject({
    code: 'vault_backup_required',
    body: expect.objectContaining({ ...room.target, kind: 'family' }),
  });

  await expect(check([householdPin])).rejects.toMatchObject({
    code: 'vault_backup_required',
    body: expect.objectContaining({ ...personal, kind: 'personal' }),
  });

  await expect(check([personalPin, householdPin])).resolves.toBeUndefined();
});
