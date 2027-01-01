import { randomBytes, randomUUID } from 'node:crypto';

import { householdDirectorySchema } from '@nive/household/access';
import {
  legacyVaultProduct,
  niveVaultProduct,
  rosterSchema,
  vaultProductHeader,
  vaultProductProtocol,
  verifyMembershipRecord,
  type VaultProduct,
} from '@visomi-stack/shared-db';
import { authSchema, persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { AuthMail } from '@visomi-stack/backend-shared';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { membershipCrypto } from '../../src/db/device-proof';
import { Access } from '../../src/access/service';
import { ChangeProof } from '../../src/auth/change-proof/service';
import { authService } from '../support/injection';

import { denied, household, joinHousehold, fresh } from './support/household';
import { recoveryCopyFixture } from './support/recovery';
import { authRuntime, browserSession, client, enableBackupObjects, origin, resource } from './support/persistence';
import { bootstrapBody, deliver, identity, membershipHead, request, transition, vaultBase } from './support/vault';

enableBackupObjects((objects) => objects);

async function setup(product: VaultProduct = legacyVaultProduct) {
  const browser = await client();
  const owner =
    product === legacyVaultProduct
      ? browser
      : {
          ...browser,
          call: (path: string, method?: string, body?: unknown, headers?: Record<string, string>) =>
            browser.call(path, method, body, { ...headers, [vaultProductHeader]: vaultProductProtocol }),
        };
  const target = await (product === legacyVaultProduct
    ? owner.call('/vault/workspaces/setup', 'POST', {}).then(({ body }) => body)
    : Access.vault(resource.db).startVault(owner.actor, {}, product));

  if (!target) {
    throw new Error('synthetic_vault_setup_failed');
  }

  const path = vaultBase(target);
  const device = identity();
  const proof = await request(owner, target, device);
  const { primary } = await bootstrapBody(device, proof);
  const head = await verifyMembershipRecord(membershipCrypto, primary);

  const challenge = async (current = head) => {
    const recovery = identity(device.encryption);
    const recoveryProof = await request(owner, target, recovery);
    const delivery = deliver(recoveryProof);
    const record = await transition(device, current, {
      kind: 'approve',
      memberKind: 'recovery',
      proof: recoveryProof,
      delivery,
    });
    const copy = recoveryCopyFixture(record, device.keys.signing);

    return { record, copy, recovery };
  };
  const download = async (account = owner, authenticatedAt = Date.now(), destination = path, body = {}) => {
    const verified = await browserSession({
      ...account.actor.principal,
      authenticatedAt,
      secondFactor: 'email',
    });

    return account.call(`${destination}/recovery-copies`, 'POST', body, {
      cookie: `visomi.sid=${verified.cookie}`,
      'x-csrf-token': verified.csrf,
    });
  };
  const stored = () =>
    resource.db.select().from(vaultSchema.recoveryCopies).where(eq(vaultSchema.recoveryCopies.scopeId, target.scopeId));

  return { owner, target, device, primary, path, challenge, download, stored };
}

it.each(['owner', 'scope', 'identity', 'origin', 'checkpoint', 'epoch', 'signer', 'signing key'] as const)(
  'rejects a copy with the wrong %s without committing enrollment',
  async (wrong) => {
    const f = await setup();
    const { record, copy } = await f.challenge();
    const id = crypto.randomUUID();

    switch (wrong) {
      case 'owner':
        copy.recipient.ownerId = id;
        break;
      case 'scope':
        copy.recipient.key.scope.tenantId = id;
        break;
      case 'identity':
        copy.recipient.deviceId = id;
        break;
      case 'origin':
        copy.origin = 'https://other.example.test';
        break;
      case 'epoch':
        copy.membership.epoch += 1;
        break;
      case 'checkpoint':
        copy.membership.checkpoint = Buffer.alloc(32).toString('base64url');
        break;
      case 'signer':
        copy.signer.deviceId = id;
        break;
      case 'signing key':
        copy.signer.signing = Buffer.alloc(91).toString('base64url');
        break;
    }

    await expect(
      f.owner.call(`${f.path}/devices/bootstrap`, 'POST', {
        primary: f.primary,
        recovery: record,
        recoveryCopy: copy,
      }),
    ).resolves.toMatchObject({ status: 400, body: { error: 'request_invalid' } });

    await expect(f.owner.call(`${f.path}/devices`)).resolves.toMatchObject({ status: 409 });

    await expect(f.stored()).resolves.toHaveLength(0);
  },
);

it('rejects a copy without a recovery approval and rolls back device enrollment', async () => {
  const f = await setup();
  const { copy } = await f.challenge();

  await expect(
    f.owner.call(`${f.path}/devices/bootstrap`, 'POST', {
      primary: f.primary,
      recoveryCopy: copy,
    }),
  ).resolves.toMatchObject({ status: 400, body: { error: 'device_proof_invalid' } });

  await expect(f.owner.call(`${f.path}/devices/bootstrap`, 'POST', { primary: f.primary })).resolves.toMatchObject({
    status: 200,
  });

  const proof = await request(f.owner, f.target, identity(f.device.encryption));
  const head = await membershipHead(f.owner, f.target);
  const approval = await transition(f.device, head, {
    kind: 'approve',
    memberKind: 'device',
    proof,
    delivery: deliver(proof),
  });
  const invalid = recoveryCopyFixture(approval, f.device.keys.signing);

  await expect(
    f.owner.call(`${f.path}/devices/approve`, 'POST', {
      ...approval,
      recoveryCopy: invalid,
    }),
  ).resolves.toMatchObject({ status: 400, body: { error: 'request_invalid' } });

  await expect(f.owner.call(`${f.path}/devices`)).resolves.toMatchObject({
    status: 200,
    body: { epoch: head.pin.epoch },
  });

  await expect(f.stored()).resolves.toHaveLength(0);
});

it('requires a Nive recovery backup before removing the account passkey', async () => {
  const f = await setup(niveVaultProduct);
  const { sessionId: sid, principal: current } = f.owner.actor;
  const { config } = authRuntime;
  const [credential] = await resource.db
    .insert(authSchema.credentials)
    .values({
      id: randomUUID(),
      userId: current.id,
      credentialId: randomBytes(32).toString('base64url'),
      publicKey: Buffer.from('synthetic-public-key').toString('base64url'),
      rpId: config.vaultRpId,
      backupEligible: false,
      backupState: false,
      purpose: 'combined',
    })
    .returning();
  const code = vi.fn<AuthMail['code']>().mockResolvedValue(undefined);
  const proofs = authService(ChangeProof, resource.db, config, [{ provide: AuthMail, useValue: { code } }]);
  const verifier = randomBytes(32).toString('base64url');
  const browser = { sid, current, origin };
  const { operationId } = await proofs.start(
    browser,
    { method: 'email', verifier, intent: { action: 'remove-passkey', target: credential.id } },
    'en',
  );

  await proofs.verify(browser, { operationId, verifier, code: code.mock.calls[0][2] });

  await expect(f.owner.call(`${f.path}/devices/bootstrap`, 'POST', { primary: f.primary })).resolves.toMatchObject({
    status: 200,
  });

  const removal = `/vault/unlock-passkeys/${credential.id}`;
  const input = { proof: { operationId, verifier } };

  await expect(f.owner.call(removal, 'DELETE', input)).resolves.toMatchObject({
    status: 409,
    body: { error: 'vault_backup_required' },
  });

  const head = await membershipHead(f.owner, f.target);
  const backup = await f.challenge(head);

  await expect(
    f.owner.call(`${f.path}/devices/approve`, 'POST', { ...backup.record, recoveryCopy: backup.copy }),
  ).resolves.toMatchObject({ status: 200 });

  const removed = await fetch(new URL(removal, origin), {
    method: 'DELETE',
    headers: {
      cookie: `visomi.sid=${f.owner.browserAuth.cookie}`,
      origin,
      'x-csrf-token': f.owner.browserAuth.csrf,
      'content-type': 'application/json',
      [vaultProductHeader]: vaultProductProtocol,
    },
    body: JSON.stringify(input),
  });

  expect(removed.status).toBe(204);

  const [stored] = await resource.db
    .select()
    .from(authSchema.credentials)
    .where(eq(authSchema.credentials.id, credential.id));

  expect(stored.revokedAt).toBeInstanceOf(Date);

  await expect(f.stored()).resolves.toHaveLength(1);
});

it('stores the copy with the approval, keeps legacy approval compatible, gates reads and deletes on revoke', async () => {
  const f = await setup();
  const first = await f.challenge();

  await expect(
    f.owner.call(`${f.path}/devices/bootstrap`, 'POST', {
      primary: f.primary,
      recovery: first.record,
      recoveryCopy: first.copy,
    }),
  ).resolves.toMatchObject({ status: 200 });

  await expect(f.stored()).resolves.toHaveLength(1);

  const head = await membershipHead(f.owner, f.target);
  const legacy = await f.challenge(head);

  await expect(f.owner.call(`${f.path}/devices/approve`, 'POST', legacy.record)).resolves.toMatchObject({
    status: 200,
  });

  await expect(f.stored()).resolves.toHaveLength(1);

  await expect(f.owner.call(`${f.path}/recovery-copies`, 'POST', {})).resolves.toMatchObject({ status: 401 });

  const other = await client();

  await expect(f.download(other)).resolves.toMatchObject({ status: 403 });

  await expect(f.download(f.owner, Date.now() - 360_000)).resolves.toMatchObject({ status: 401 });

  await expect(f.download()).resolves.toMatchObject({
    status: 200,
    body: { copies: [first.copy] },
    cache: 'private, no-store',
  });

  const current = await membershipHead(f.owner, f.target);
  const revoke = await transition(f.device, current, { kind: 'revoke', deviceIds: [first.recovery.id] });

  await expect(f.owner.call(`${f.path}/devices/revoke`, 'POST', revoke)).resolves.toMatchObject({ status: 200 });

  await expect(f.stored()).resolves.toHaveLength(0);

  await expect(f.download()).resolves.toMatchObject({ status: 200, body: { copies: [] } });
});

it.each(['freeze', 'vault deletion', 'account deletion'] as const)('deletes the copy on %s', async (action) => {
  const f = await setup();
  const { record, copy, recovery } = await f.challenge();

  await expect(
    f.owner.call(`${f.path}/devices/bootstrap`, 'POST', {
      primary: f.primary,
      recovery: record,
      recoveryCopy: copy,
    }),
  ).resolves.toMatchObject({ status: 200 });

  await expect(f.stored()).resolves.toHaveLength(1);

  if (action === 'freeze') {
    await resource.db
      .update(vaultSchema.keyDevices)
      .set({ removalRequested: true })
      .where(eq(vaultSchema.keyDevices.id, recovery.id));
  } else if (action === 'vault deletion') {
    await resource.db
      .update(persistenceSchema.scopes)
      .set({ deletingBackup: true })
      .where(eq(persistenceSchema.scopes.id, f.target.scopeId));
  } else {
    await resource.db.delete(authSchema.users).where(eq(authSchema.users.id, f.owner.actor.principal.id));
  }

  await expect(f.stored()).resolves.toHaveLength(0);
});

it('limits download requests per account across fresh sessions', async () => {
  const f = await setup();

  const foreign = await setup();

  for (let i = 0; i < 5; i++) {
    await expect(f.download(f.owner, Date.now(), foreign.path)).resolves.toMatchObject({ status: 403 });

    await expect(f.download(f.owner, Date.now(), f.path, { unexpected: true })).resolves.toMatchObject({ status: 400 });

    await expect(f.download()).resolves.toMatchObject({ status: 200, cache: 'private, no-store' });
  }

  await expect(f.download()).resolves.toMatchObject({ status: 429 });

  await expect(f.download(f.owner, Date.now(), foreign.path)).resolves.toMatchObject({ status: 403 });
});

it('counts concurrent downloads without exhausting the database pool', async () => {
  const f = await setup();
  const unrelated = await client();
  const verified = await browserSession({
    ...f.owner.actor.principal,
    authenticatedAt: Date.now(),
    secondFactor: 'email',
  });
  const count = resource.pool.options.max + 5;
  const requests = Array.from({ length: count }, () =>
    f.owner.call(
      `${f.path}/recovery-copies`,
      'POST',
      {},
      {
        cookie: `visomi.sid=${verified.cookie}`,
        'x-csrf-token': verified.csrf,
      },
    ),
  );
  const [downloads, directory] = await Promise.all([Promise.all(requests), unrelated.call('/vault/workspaces')]);

  expect(directory.status).toBe(200);
  expect(downloads.map(({ status }) => status).sort()).toEqual([
    ...Array<number>(5).fill(200),
    ...Array<number>(count - 5).fill(429),
  ]);
  expect(downloads.every(({ cache }) => cache === 'private, no-store')).toBe(true);
});

it.each([
  ['success', legacyVaultProduct],
  ['invalid rotation', legacyVaultProduct],
  ['last stored backup', legacyVaultProduct],
  ['frozen backup', legacyVaultProduct],
  ['success', niveVaultProduct],
] as const)('handles atomic replacement and replay (%s on %s)', async (outcome, product) => {
  const f = await setup(product);
  const old = await f.challenge();

  expect(old.copy.recipient.key.product).toBe(product);

  await expect(
    f.owner.call(`${f.path}/devices/bootstrap`, 'POST', {
      primary: f.primary,
      recovery: old.record,
      recoveryCopy: old.copy,
    }),
  ).resolves.toMatchObject({ status: 200 });

  const initial = await membershipHead(f.owner, f.target);
  const replacement = await f.challenge(initial);

  await expect(
    f.owner.call(`${f.path}/devices/approve`, 'POST', {
      ...replacement.record,
      ...(outcome === 'last stored backup' ? {} : { recoveryCopy: replacement.copy }),
    }),
  ).resolves.toMatchObject({ status: 200 });

  if (outcome === 'success') {
    const download = await f.download();

    expect(download.body).toMatchObject({ copies: [replacement.copy, old.copy] });
  }

  const before = await membershipHead(f.owner, f.target);
  const revoke = await transition(f.device, before, { kind: 'revoke', deviceIds: [old.recovery.id] });
  const revoked = await verifyMembershipRecord(membershipCrypto, revoke, before);
  const rotate = await transition(f.device, revoked, {
    kind: 'rotate',
    deliveries: [...revoked.members.values()].map(({ challenge }) => deliver(challenge, 2)),
  });
  const path = `${f.path}/devices/replace-recovery`;

  if (outcome === 'success') {
    for (const invalid of [
      { revoke: rotate, rotate },
      { revoke, rotate: revoke },
      {
        revoke: {
          ...revoke,
          payload: {
            ...revoke.payload,
            change: {
              kind: 'revoke',
              deviceIds: [old.recovery.id, replacement.recovery.id],
            },
          },
        },
        rotate,
      },
    ]) {
      await expect(f.owner.call(path, 'POST', invalid)).resolves.toMatchObject({ status: 400 });
    }
  } else if (outcome === 'frozen backup') {
    await resource.db
      .update(vaultSchema.keyDevices)
      .set({ removalRequested: true })
      .where(eq(vaultSchema.keyDevices.id, old.recovery.id));
  } else if (outcome === 'invalid rotation') {
    rotate.signature = Buffer.alloc(64).toString('base64url');
  }

  const response = await f.owner.call(path, 'POST', { revoke, rotate });

  if (outcome === 'success') {
    expect(response).toMatchObject({
      status: 200,
      body: { phase: 'ready', generation: 2, epoch: before.pin.epoch + 2 },
    });

    const result = await f.owner.call(`${f.path}/devices`);
    const { records } = rosterSchema.parse(result.body).membership;

    expect(records.slice(-2).map(({ next }) => next)).toEqual([revoke.next, rotate.next]);
    const copies = await f.stored();

    expect(copies.map(({ deviceId }) => deviceId)).toEqual([replacement.recovery.id]);

    const replay = await f.owner.call(path, 'POST', { revoke, rotate });
    const current = await membershipHead(f.owner, f.target);

    expect(replay.status).toBe(403);
    expect(current.pin.checkpoint).toBe(rotate.next);
  } else {
    const current = await membershipHead(f.owner, f.target);
    const copies = await f.stored();
    const roster = await f.owner.call(`${f.path}/devices`);

    const status = { 'invalid rotation': 400, 'last stored backup': 409, 'frozen backup': 403 };

    expect(response.status).toBe(status[outcome]);
    expect(current.pin).toEqual(before.pin);
    expect(copies.some(({ deviceId }) => deviceId === old.recovery.id)).toBe(outcome !== 'frozen backup');
    expect(roster.body).toMatchObject({ phase: 'ready' });
  }
});

it('only reports owned copies and refuses to replace another Household member’s backup', async () => {
  const room = await household();
  const { owner, member, signer, target, access, path } = room;
  const { device } = await joinHousehold(room, member);
  const directory = await owner.call(access);
  const memberId = householdDirectorySchema.parse(directory.body).members.find(({ role }) => role === 'member')!.id;

  await expect(owner.call(`${access}/members/${memberId}/role`, 'POST', { role: 'co-admin' })).resolves.toMatchObject({
    status: 200,
  });

  const recoveryIds = [];

  for (const [account, approver] of [
    [owner, signer],
    [member, device],
  ] as const) {
    const recovery = identity(approver.encryption);
    const proof = await request(account, target, recovery);
    const head = await membershipHead(owner, target);
    const record = await transition(approver, head, {
      kind: 'approve',
      memberKind: 'recovery',
      proof,
      delivery: deliver(proof),
    });
    const recoveryCopy = recoveryCopyFixture(record, approver.keys.signing);

    const verified = await fresh(account);

    await expect(
      account.call(`${path}/devices/approve`, 'POST', { ...record, recoveryCopy }, verified),
    ).resolves.toMatchObject({
      status: 200,
    });

    await expect(account.call(`${path}/recovery-copies`, 'POST', {}, verified)).resolves.toMatchObject({
      status: 200,
      body: { copies: [recoveryCopy] },
    });

    recoveryIds.push(recovery.id);
  }

  const roster = await owner.call(`${path}/devices`);
  const known = rosterSchema.parse(roster.body).devices.filter(({ recoveryCopyAvailable }) => recoveryCopyAvailable);

  expect(known.map(({ id }) => id)).toEqual([recoveryIds[0]]);

  const before = await membershipHead(owner, target);
  const revoke = await transition(device, before, { kind: 'revoke', deviceIds: [recoveryIds[0]] });
  const revoked = await verifyMembershipRecord(membershipCrypto, revoke, before);
  const rotate = await transition(device, revoked, {
    kind: 'rotate',
    deliveries: [...revoked.members.values()].map(({ challenge }) => deliver(challenge, 2)),
  });

  await expect(member.call(`${path}/devices/replace-recovery`, 'POST', { revoke, rotate })).resolves.toMatchObject(
    denied,
  );

  const recoverySigner = { ...revoke, payload: { ...revoke.payload, signer: recoveryIds[1] } };

  await expect(
    member.call(`${path}/devices/replace-recovery`, 'POST', { revoke: recoverySigner, rotate }),
  ).resolves.toMatchObject(denied);

  const current = await membershipHead(owner, target);

  expect(current.pin).toEqual(before.pin);
});
