import { householdLedgerObjectId } from '@nive/household/access';
import { vaultSchema } from '@visomi-stack/backend-db';
import {
  exampleWorkspaceTargetSchema,
  retentionDayMs,
  serializeDataEnvelope,
  syncPageSchema,
  vaultSpaceUsageBody,
  vaultSpaceUsageVersion,
} from '@visomi-stack/shared-db';
import { and, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { household, joinHousehold } from './support/household';
import { browserSession, enableBackupObjects, fixture, resource } from './support/persistence';
import {
  authorize,
  boot,
  identity,
  membershipHead,
  push,
  pushHead,
  signedPull,
  signedState,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);
vi.stubEnv('VAULT_SPACE_WARNING', 'on');

const version = vaultSpaceUsageVersion;
const limitBytes = 64 * 1024 * 1024;
const genesis = { cursor: 0, checkpoint: null };

it('reports live plus history bytes to a Personal device signed into the browser or local agent', async () => {
  const { owner, outsider } = await fixture();
  const created = await owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const path = vaultBase(target);
  const signer = identity();
  const proof = await boot({ owner, target }, signer);
  const { key } = proof;
  const body = (csrf: string) => ({
    version,
    authorization: authorize(signer, key, 1, 'sync', { body: vaultSpaceUsageBody(version, csrf) }),
  });
  const usage = (csrf = owner.browserAuth.csrf) => owner.call(`${path}/space-usage`, 'POST', body(csrf));

  await expect(usage()).resolves.toMatchObject({
    status: 200,
    body: { usedBytes: 0, limitBytes, historyCleanupEnabled: false },
  });

  const first = push(signer, proof);
  const firstResult = await owner.call(`${path}/sync/push`, 'POST', first);
  const firstHead = pushHead(firstResult.body);
  const second = push(signer, proof, {
    head: firstHead,
    id: first.writes[0].envelope.context.objectId,
    revision: 2,
  });

  expect(firstResult.status).toBe(200);

  const secondResult = await owner.call(`${path}/sync/push`, 'POST', second);

  expect(secondResult.status).toBe(200);

  const firstBytes = Buffer.byteLength(serializeDataEnvelope(first.writes[0].envelope));
  const secondBytes = Buffer.byteLength(serializeDataEnvelope(second.writes[0].envelope));
  const expected = { usedBytes: firstBytes + secondBytes * 2, limitBytes, historyCleanupEnabled: false };

  await expect(usage()).resolves.toEqual({ status: 200, cache: 'no-store', body: expected });

  const agent = await browserSession({ ...owner.actor.principal, method: 'local-agent' });

  await expect(
    owner.call(`${path}/space-usage`, 'POST', body(agent.csrf), {
      cookie: `visomi.sid=${agent.cookie}`,
      'x-csrf-token': agent.csrf,
    }),
  ).resolves.toMatchObject({ status: 200, body: expected });

  await expect(usage('synthetic-different-csrf')).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_proof_invalid' },
  });

  await expect(
    owner.call(`${path}/space-usage`, 'POST', {
      version,
      authorization: authorize(signer, key, 1, 'sync', {
        body: vaultSpaceUsageBody(version + 1, owner.browserAuth.csrf),
      }),
    }),
  ).resolves.toMatchObject({ status: 400, body: { error: 'device_proof_invalid' } });

  await expect(outsider.call(`${path}/space-usage`, 'POST', body(outsider.browserAuth.csrf))).resolves.toMatchObject({
    status: 403,
  });

  const pull = signedPull(owner.browserAuth.csrf, signer, key);
  const synced = await owner.call(`${path}/sync/pull`, 'POST', pull);

  expect(synced.status).toBe(200);
  expect(syncPageSchema.parse(synced.body).events).toHaveLength(2);

  await expect(
    owner.call(`${path}/space-usage`, 'POST', { version, authorization: pull.authorization }),
  ).resolves.toMatchObject({ status: 400, body: { error: 'device_proof_invalid' } });

  const head = pushHead(secondResult.body);
  const { opaqueEvents } = vaultSchema;
  const age = (cursor: number, days: number) =>
    resource.db
      .update(opaqueEvents)
      .set({ createdAt: new Date(Date.now() - days * retentionDayMs) })
      .where(and(eq(opaqueEvents.scopeId, target.scopeId), eq(opaqueEvents.cursor, cursor)));
  const compact = () => owner.call(`${path}/maintenance`, 'POST', { limit: 100 });

  await age(firstHead.cursor, 31);

  await age(head.cursor, 29);

  await expect(compact()).resolves.toMatchObject({ status: 200, body: { events: 0 } });

  await expect(usage()).resolves.toMatchObject({ body: expected });

  const membership = await membershipHead(owner, target);
  const checkpoint = await signedState(signer, membership, head, [second.writes[0].envelope]);

  await expect(owner.call(`${path}/sync/checkpoint`, 'POST', checkpoint)).resolves.toMatchObject({ status: 200 });

  await expect(compact()).resolves.toMatchObject({ status: 200, body: { events: 1, publishedObjects: 1 } });

  await expect(usage()).resolves.toMatchObject({ body: { ...expected, usedBytes: secondBytes * 2 } });
});

it('reports the same usage to an enrolled Household member and its owner', async () => {
  const room = await household();
  const { owner, member, signer, path, target, first } = room;
  const { device } = await joinHousehold(room, member);
  const { key, pin } = await membershipHead(owner, target);
  const write = push(signer, first, { head: genesis, id: householdLedgerObjectId, epoch: pin.epoch });

  await expect(owner.call(`${path}/sync/push`, 'POST', write)).resolves.toMatchObject({ status: 200 });

  const usedBytes = Buffer.byteLength(serializeDataEnvelope(write.writes[0].envelope)) * 2;
  const expected = { status: 200, cache: 'no-store', body: { usedBytes, limitBytes, historyCleanupEnabled: false } };
  const usage = (reader: typeof member, enrolled: typeof device) =>
    reader.call(`${path}/space-usage`, 'POST', {
      version,
      authorization: authorize(enrolled, key, pin.epoch, 'sync', {
        body: vaultSpaceUsageBody(version, reader.browserAuth.csrf),
      }),
    });

  await expect(usage(owner, signer)).resolves.toEqual(expected);

  await expect(usage(member, device)).resolves.toEqual(expected);

  await expect(usage(member, signer)).resolves.toMatchObject({
    status: 403,
    body: { error: 'device_approval_required' },
  });
});
