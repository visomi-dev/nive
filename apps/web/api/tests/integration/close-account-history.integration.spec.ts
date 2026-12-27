import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { householdDirectorySchema, householdLedgerObjectId, householdRemovalSchema } from '@nive/household/access';
import { authSchema, persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { AuthMail } from '@visomi-stack/backend-shared';
import { authenticator } from '@visomi-stack/dev-testing';
import { backupBucket } from '@visomi-stack/dev-testing/s3';
import {
  exampleWorkspaceTargetSchema,
  retentionDayMs,
  syncPageSchema,
  syncRecoverySchema,
  syncStateUnit,
} from '@visomi-stack/shared-db';
import { and, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { EmailIdentity } from '../../src/auth/email/service';
import { Passkeys } from '../../src/auth/passkeys/service';
import { authConfig } from '../../src/auth/shared/config';
import { authInjector } from '../support/injection';

import { household, joinHousehold } from './support/household';
import { client, enableBackupObjects, postgres, resource, s3Endpoint } from './support/persistence';
import {
  boot,
  deliver,
  identity,
  membershipHead,
  push,
  pushHead,
  request,
  signedPull,
  signedState,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

function closeCommand(email: string, args: string[] = []) {
  const cwd = fileURLToPath(new URL('../../../../../', import.meta.url));

  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', 'tools/deployment/close-account.mjs', ...args],
      {
        cwd,
        timeout: 30_000,
        env: {
          ...process.env,
          NODE_ENV: 'test',
          DATABASE_URL: postgres.url,
          REALTIME_REDIS_URL: 'redis://127.0.0.1:1',
          PRIVATE_S3_ENDPOINT: s3Endpoint,
          PRIVATE_S3_BUCKET: backupBucket,
          PRIVATE_S3_ACCESS_KEY: 'visomi_s3_test',
          PRIVATE_S3_SECRET_KEY: 'synthetic-s3-test-password',
          CLOSE_ACCOUNT_STATE_DIR: join(postgres.directory, 'closure-history'),
        },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );

    child.stdin!.end(`${email}\n`);
  });
}

async function register(email: string) {
  const config = authConfig({ origin: 'https://vault.example.test', secret: 'synthetic-session-secret-32-bytes' });
  let code = '';
  const injection = authInjector(resource.db, config, [
    {
      provide: AuthMail,
      useValue: {
        code: async (_email: string, _purpose: string, value: string) => {
          code = value;
        },
      },
    },
  ]);
  const passkeys = injection.get<Passkeys>(Passkeys);
  const emailIdentity = injection.get<EmailIdentity>(EmailIdentity);
  const sid = randomUUID();

  await resource.db.insert(authSchema.sessions).values({
    sid,
    sess: {},
    expire: new Date(Date.now() + 60_000),
  });

  const device = authenticator();
  const options = await passkeys.registrationOptions(sid, undefined, email);
  const response = device.register(options.options.challenge, config.origin, config.vaultRpId);
  const created = await passkeys.register(sid, options.challengeId, response, {});
  const { flowId } = await emailIdentity.emailStart(sid, created, 'en');

  const verified = await emailIdentity.emailComplete(sid, created, flowId, code);

  return verified.user;
}

async function closeThroughCli(address: string) {
  const dry = await closeCommand(address);
  const token = dry.split('\n').find((line) => line.startsWith('Confirmation token: '));

  expect(token).toBeDefined();

  return closeCommand(address, ['--apply', '--confirm', token!.slice('Confirmation token: '.length)]);
}

it('keeps a Household usable after the command deletes a former member who published history', async () => {
  const room = await household();
  const { owner, target, path, access, signer, first } = room;
  const member = await client();
  const personal = await member.call('/vault/workspaces/setup', 'POST', {});
  const personalTarget = exampleWorkspaceTargetSchema.parse(personal.body);
  const personalDevice = identity();
  const personalProof = await boot({ ...room, target: personalTarget, owner: member }, personalDevice);

  const personalWrite = await member.call(
    `${vaultBase(personalTarget)}/sync/push`,
    'POST',
    push(personalDevice, personalProof),
  );

  expect(personalWrite.status).toBe(200);

  const joined = await joinHousehold(room, member);
  const current = await membershipHead(owner, target);
  const start = { cursor: 0, checkpoint: null };
  const original = push(joined.device, joined.proof, {
    id: householdLedgerObjectId,
    epoch: current.pin.epoch,
  });
  const published = await member.call(`${path}/sync/push`, 'POST', original);

  expect(published.status).toBe(200);
  const head = pushHead(published.body);

  const roster = await owner.call(access);
  const { members } = householdDirectorySchema.parse(roster.body);
  const removal = `${access}/members/${members.find(({ role }) => role === 'member')!.id}`;
  const review = await owner.call(`${removal}/removal`);
  const { ids } = householdRemovalSchema.parse(review.body);
  const revoke = await transition(signer, current, { kind: 'revoke', deviceIds: ids });

  const removed = await owner.call(`${removal}/remove`, 'POST', revoke);

  expect(removed.status).toBe(200);
  const rotating = await membershipHead(owner, target);
  const rotate = await transition(signer, rotating, { kind: 'rotate', deliveries: [deliver(first, 2)] });

  const rotated = await owner.call(`${path}/devices/rotate`, 'POST', rotate);

  expect(rotated.status).toBe(200);
  const before = await membershipHead(owner, target);
  const account = member.actor.principal.id;

  const [former] = await resource.db
    .select()
    .from(persistenceSchema.memberships)
    .where(
      and(
        eq(persistenceSchema.memberships.tenantId, target.tenantId),
        eq(persistenceSchema.memberships.userId, account),
      ),
    );

  expect(former.revokedAt).toBeInstanceOf(Date);
  const [formerDevice] = await resource.db
    .select()
    .from(vaultSchema.keyDevices)
    .where(eq(vaultSchema.keyDevices.id, joined.device.id));

  expect(formerDevice.revokedAt).toBeInstanceOf(Date);
  const proofs = await resource.db
    .select()
    .from(vaultSchema.syncPublishProofs)
    .where(eq(vaultSchema.syncPublishProofs.scopeId, target.scopeId));

  expect(proofs).toEqual([]);

  const membershipLog = async () =>
    resource.db
      .select()
      .from(vaultSchema.keyMembership)
      .where(eq(vaultSchema.keyMembership.scopeId, target.scopeId))
      .orderBy(vaultSchema.keyMembership.epoch);
  const signedRecords = await membershipLog();
  const address = member.actor.principal.email!;
  const closed = await closeThroughCli(address);
  const oldAccount = await resource.db.select().from(authSchema.users).where(eq(authSchema.users.id, account));
  const remainingRecords = await membershipLog();
  const oldPersonal = await resource.db
    .select()
    .from(persistenceSchema.tenants)
    .where(eq(persistenceSchema.tenants.id, personalTarget.tenantId));
  const oldDevice = await resource.db
    .select()
    .from(vaultSchema.keyDevices)
    .where(eq(vaultSchema.keyDevices.id, joined.device.id));
  const oldAccess = await member.call(access);

  expect(closed).toContain('Account closure complete.');
  expect(oldAccount).toEqual([]);
  expect(remainingRecords).toEqual(signedRecords);
  expect(oldPersonal).toEqual([]);
  expect(oldDevice).toEqual([]);
  expect(oldAccess.status).toBe(401);

  const registered = await register(address);

  expect(registered).toMatchObject({ email: address, emailVerified: true });
  expect(registered.id).not.toBe(account);

  const after = await membershipHead(owner, target);

  expect(after).toEqual(before);

  const pull = (device: typeof signer, membership: typeof after) =>
    owner.call(
      `${path}/sync/pull`,
      'POST',
      signedPull(
        owner.browserAuth.csrf,
        device,
        membership.key,
        { protocols: [2], head: start, signedState: true },
        { epoch: membership.pin.epoch },
      ),
    );
  const replay = await pull(signer, after);

  expect(replay.status).toBe(200);
  expect(syncPageSchema.parse(replay.body)).toMatchObject({
    head,
    events: [{ envelope: original.writes[0].envelope }],
  });

  const replacement = push(signer, first, {
    head,
    id: householdLedgerObjectId,
    generation: 2,
    epoch: after.pin.epoch,
    revision: 2,
  });
  const revised = await owner.call(`${path}/sync/push`, 'POST', replacement);

  expect(revised.status).toBe(200);
  const revisedHead = pushHead(revised.body);
  const envelope = replacement.writes[0].envelope;
  const checkpoint = await signedState(signer, after, revisedHead, [envelope]);

  const checkpointed = await owner.call(`${path}/sync/checkpoint`, 'POST', checkpoint);

  expect(checkpointed.status).toBe(200);

  await resource.db
    .update(vaultSchema.opaqueEvents)
    .set({ createdAt: new Date(Date.now() - 31 * retentionDayMs) })
    .where(eq(vaultSchema.opaqueEvents.scopeId, target.scopeId));

  const maintenance = await owner.call(`${path}/maintenance`, 'POST', { limit: 2 });

  expect(maintenance).toMatchObject({
    status: 200,
    body: { events: 2 },
  });

  const linked = identity();
  const proof = await request(owner, target, linked);
  const approval = await transition(signer, after, {
    kind: 'approve',
    memberKind: 'device',
    proof,
    delivery: deliver(proof),
  });

  const approved = await owner.call(`${path}/devices/approve`, 'POST', approval);

  expect(approved.status).toBe(200);

  const enrolled = await membershipHead(owner, target);
  const restored = await pull(linked, enrolled);

  expect(restored.status).toBe(200);
  expect(syncRecoverySchema.parse(restored.body)).toMatchObject({
    floor: revisedHead,
    units: [syncStateUnit(envelope)],
  });
}, 30_000);

it('allows an owner to close after deleting their shared Household in the app', async () => {
  const room = await household();
  const { owner, target, tenant, outsider } = room;

  await joinHousehold(room, outsider);

  // The generic test fixture also provisions a shared non-Household tenant.
  await resource.db.delete(persistenceSchema.tenants).where(eq(persistenceSchema.tenants.id, tenant.tenantId));

  const address = owner.actor.principal.email!;

  await expect(closeCommand(address)).rejects.toThrow('Delete the Household in the app');

  const removed = await owner.call(`/vault/workspaces/${target.tenantId}/${target.scopeId}`, 'DELETE', {
    confirmScopeId: target.scopeId,
  });

  expect(removed.status).toBe(200);

  const shell = await resource.db
    .select()
    .from(persistenceSchema.memberships)
    .where(eq(persistenceSchema.memberships.tenantId, target.tenantId));

  expect(shell).toHaveLength(2);

  const closed = await closeThroughCli(address);
  const remaining = await resource.db
    .select()
    .from(authSchema.users)
    .where(eq(authSchema.users.id, outsider.actor.principal.id));

  expect(closed).toContain('Account closure complete.');
  expect(remaining).toHaveLength(1);
}, 30_000);
