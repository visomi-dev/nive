import { createHmac } from 'node:crypto';

import { householdLedgerObjectId } from '@nive/household/access';
import { authSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  createOperationId,
  exampleWorkspaceTargetSchema,
  rosterSchema,
  syncActivityBody,
  syncActivityPageSchema,
  syncBatchBody,
  syncCheckpointMessage,
  syncHeadSchema,
  syncPageSchema,
  syncPushReceiptSchema,
  syncWriteBody,
  verifySyncPublish,
  type SyncBatch,
  type SyncHead,
} from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { Access } from '../../src/access/service';
import { membershipCrypto } from '../../src/db/device-proof';
import { OpaqueSync } from '../../src/db/opaque';

import { household } from './support/household';
import {
  browserSession,
  enableBackupObjects,
  fixture,
  policy,
  resource,
  syntheticPersistenceSecret,
} from './support/persistence';
import {
  authorize,
  boot,
  deliver,
  digest,
  identity,
  membershipHead,
  push,
  request,
  signedPull,
  signedState,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

const empty = { cursor: 0, checkpoint: null };
const ledgerObject = crypto.randomUUID();
const { opaqueEvents, syncPublishProofs } = vaultSchema;

async function setupActivity(objectBackup = true) {
  const { owner, outsider, ...f } = await fixture();
  const requestWorkspace = objectBackup ? owner.call('/vault/workspaces/setup', 'POST', {}) : undefined;
  const created = await requestWorkspace;
  const target = created ? exampleWorkspaceTargetSchema.parse(created.body) : f.target;
  const path = vaultBase(target);
  const browser = identity();
  const primary = await boot({ ...f, owner, outsider, target }, browser);
  const runtime = identity(browser.encryption);
  const member = await request(owner, target, runtime);
  const genesis = await membershipHead(owner, target);
  const approved = await transition(browser, genesis, {
    kind: 'approve',
    memberKind: 'device',
    proof: member,
    delivery: deliver(member),
  });

  await expect(owner.call(`${path}/devices/approve`, 'POST', approved)).resolves.toMatchObject({ status: 200 });

  const session = await browserSession({ ...owner.actor.principal, method: 'local-agent' });
  const runtimePush = (body: unknown) =>
    owner.call(`${path}/sync/push`, 'POST', body, {
      cookie: `visomi.sid=${session.cookie}`,
      'x-csrf-token': session.csrf,
    });
  const activity = (through: SyncHead, device = browser, epoch = 2, after: number | null = null) => {
    const query = { through, after };
    const authorization = authorize(device, primary.key, epoch, 'sync', {
      body: syncActivityBody(query, owner.browserAuth.csrf),
    });

    return owner.call(`${path}/sync/activity`, 'POST', { ...query, authorization });
  };
  const proofs = () =>
    resource.db
      .select()
      .from(syncPublishProofs)
      .where(eq(syncPublishProofs.scopeId, target.scopeId))
      .orderBy(syncPublishProofs.cursor);

  return { owner, outsider, target, path, browser, runtime, primary, member, runtimePush, activity, proofs };
}

type ActivityFixture = Awaited<ReturnType<typeof setupActivity>>;

function batch({ runtime, member }: ActivityFixture, head: SyncHead): SyncBatch {
  const first = push(runtime, member, { head, epoch: 2 });
  const cursor = head.cursor + 1;
  const checkpoint = digest(syncCheckpointMessage(cursor, head.checkpoint, first.envelope));
  const last = push(runtime, member, {
    head: { cursor, checkpoint },
    epoch: 2,
    id: ledgerObject,
  });
  const body = {
    protocol: 2 as const,
    operationId: createOperationId(crypto),
    head,
    writes: [first, last].map(({ envelope, expectedRevision }) => ({ envelope, expectedRevision })),
  };
  const authorization = authorize(runtime, member.key, 2, 'sync', {
    body: syncBatchBody(body),
    operationId: body.operationId,
  });

  return { ...body, authorization };
}

it('preserves the strict 0.3.0 sync contract and verifies a historical runtime proof after revocation', async () => {
  const f = await setupActivity();
  const stage = push(f.runtime, f.member, { epoch: 2 });
  const staged = await f.runtimePush({ ...stage, protocols: [1] });

  expect(staged.status).toBe(200);
  const stagedReceipt = syncPushReceiptSchema.parse(staged.body);

  expect(stagedReceipt).toMatchObject({ cursor: 1, protocol: 1 });

  const written = batch(
    f,
    syncHeadSchema.parse({ cursor: stagedReceipt.cursor, checkpoint: stagedReceipt.checkpoint }),
  );
  const forged = {
    ...written,
    authorization: { ...written.authorization, signature: Buffer.alloc(64).toString('base64url') },
  };
  const wrongEpoch = {
    ...written,
    authorization: authorize(f.runtime, f.member.key, 1, 'sync', {
      body: syncBatchBody(written),
      operationId: written.operationId,
    }),
  };

  await expect(f.runtimePush(forged)).resolves.toMatchObject({ status: 400, body: { error: 'device_proof_invalid' } });

  await expect(f.runtimePush(wrongEpoch)).resolves.toMatchObject({
    status: 409,
    body: { error: 'device_state_conflict' },
  });

  await expect(f.proofs()).resolves.toHaveLength(1);

  const response = await f.runtimePush({ ...written, protocols: [2] });
  const { cursor, checkpoint, protocol } = syncPushReceiptSchema.parse(response.body);
  const through = { cursor, checkpoint };

  expect(response.status).toBe(200);
  expect(protocol).toBe(2);

  await expect(f.runtimePush(written)).resolves.toMatchObject({ status: 200, body: response.body });

  await expect(f.proofs()).resolves.toMatchObject([
    { cursor: 1, count: 1 },
    { cursor: 3, count: 2 },
  ]);

  const pull = signedPull(
    f.owner.browserAuth.csrf,
    f.browser,
    f.primary.key,
    {
      protocols: [1, 2],
      head: empty,
      writerState: true,
      signedState: true,
    },
    { epoch: 2 },
  );
  const pulled = await f.owner.call(`${f.path}/sync/pull`, 'POST', pull);

  expect(pulled.status).toBe(200);
  expect(syncPageSchema.parse(pulled.body).head).toEqual(through);

  await expect(f.activity(through, identity(f.browser.encryption))).resolves.toMatchObject({ status: 403 });

  await expect(f.activity(through, f.browser, 1)).resolves.toMatchObject({ status: 409 });

  await expect(f.activity(through, f.browser, 2, cursor + 1)).resolves.toMatchObject({ status: 409 });

  const old = await membershipHead(f.owner, f.target);
  const revoked = await transition(f.browser, old, { kind: 'revoke', deviceIds: [f.runtime.id] });

  await expect(f.owner.call(`${f.path}/devices/revoke`, 'POST', revoked)).resolves.toMatchObject({ status: 200 });

  await expect(f.activity(through, f.runtime, 3)).resolves.toMatchObject({ status: 403 });

  const roster = await f.owner.call(`${f.path}/devices`);
  const head = await membershipHead(f.owner, f.target);
  const membership = { head, records: rosterSchema.parse(roster.body).membership.records };
  const history = await f.activity(through, f.browser, 3);

  expect(history).toMatchObject({ status: 200, cache: 'private, no-store' });

  const { events } = syncActivityPageSchema.parse(history.body);
  const publish = events!.slice(-2);
  const proof = publish[1].proof!;

  expect(proof).toMatchObject({ localAgent: true, deviceId: f.runtime.id, epoch: 2 });

  await expect(verifySyncPublish(proof, publish, membership, membershipCrypto)).resolves.toBe(true);

  await expect(verifySyncPublish({ ...proof, epoch: 3 }, publish, membership, membershipCrypto)).resolves.toBe(false);

  const forgedProof = { ...proof, signature: forged.authorization.signature };

  await expect(verifySyncPublish(forgedProof, publish, membership, membershipCrypto)).resolves.toBe(false);
});

it.each([1, 2] as const)('replays an identical protocol %i push without another event or proof', async (version) => {
  const f = await setupActivity();
  const write = version === 1 ? push(f.runtime, f.member, { epoch: 2 }) : batch(f, empty);
  const body = { ...write, protocols: [version] };
  const response = await f.runtimePush(body);

  expect(response.status).toBe(200);

  const { cursor, checkpoint } = syncPushReceiptSchema.parse(response.body);
  const proofRows = await f.proofs();

  expect(cursor).toBe(version);
  expect(proofRows).toMatchObject([{ cursor, count: version }]);

  await expect(f.runtimePush(body)).resolves.toMatchObject({ status: 200, body: response.body });

  await expect(f.proofs()).resolves.toEqual(proofRows);

  const events = await resource.db.select().from(opaqueEvents).where(eq(opaqueEvents.scopeId, f.target.scopeId));

  expect(events).toHaveLength(version);

  const since = await f.activity({ cursor, checkpoint }, f.browser, 2, cursor);

  expect(syncActivityPageSchema.parse(since.body).events).toEqual([]);
});

it('checks the signed activity request, account and replica head before serving history', async () => {
  const f = await setupActivity(false);
  const result = await f.runtimePush(batch(f, empty));

  expect(result.status).toBe(200);

  const { cursor, checkpoint } = syncPushReceiptSchema.parse(result.body);
  const through = { cursor, checkpoint };
  const query = { through, after: null };
  const path = `${f.path}/sync/activity`;
  const signed = (csrf: string) =>
    authorize(f.browser, f.primary.key, 2, 'sync', { body: syncActivityBody(query, csrf) });

  await expect(
    f.outsider.call(path, 'POST', { ...query, authorization: signed(f.outsider.browserAuth.csrf) }),
  ).resolves.toMatchObject({ status: 403 });

  await expect(
    f.owner.call(path, 'POST', { ...query, after: 1, authorization: signed(f.owner.browserAuth.csrf) }),
  ).resolves.toMatchObject({ status: 400, body: { error: 'device_proof_invalid' } });

  await expect(f.activity({ cursor, checkpoint: Buffer.alloc(32).toString('base64url') })).resolves.toMatchObject({
    status: 409,
    body: { error: 'sync_checkpoint_conflict' },
  });

  await expect(f.activity({ cursor: cursor + 1, checkpoint })).resolves.toMatchObject({
    status: 409,
    body: { error: 'sync_checkpoint_conflict' },
  });

  const first = await f.activity(through);
  const event = syncActivityPageSchema.parse(first.body).events![0];
  const historical = await f.activity({ cursor: event.cursor, checkpoint: event.checkpoint });

  expect(syncActivityPageSchema.parse(historical.body).events).toHaveLength(1);
});

it('pages inline ciphertext and restricts the activity read to Personal', async () => {
  const f = await setupActivity(false);

  await expect(f.activity(empty)).resolves.toMatchObject({ status: 200, body: { floor: empty, events: null } });

  const written = await f.runtimePush(batch(f, empty));
  const { cursor, checkpoint } = syncPushReceiptSchema.parse(written.body);
  const through = { cursor, checkpoint };
  const page = await f.activity(through, f.browser, 2, 1);

  expect(page.status).toBe(200);
  expect(syncActivityPageSchema.parse(page.body).events).toMatchObject([{ cursor: 2, proof: { count: 2 } }]);

  const h = await household();
  const householdWrite = push(h.signer, h.first, { id: householdLedgerObjectId });

  await expect(h.owner.call(`${h.path}/sync/push`, 'POST', householdWrite)).resolves.toMatchObject({ status: 200 });

  await expect(
    resource.db.select().from(syncPublishProofs).where(eq(syncPublishProofs.scopeId, h.target.scopeId)),
  ).resolves.toHaveLength(0);

  const query = { through: empty, after: null };
  const authorization = authorize(h.signer, h.first.key, 1, 'sync', {
    body: syncActivityBody(query, h.owner.browserAuth.csrf),
  });
  const read = { ...query, authorization };
  const unsupported = f.path.replace(/private-resources$/, 'family-ledger');

  await expect(h.owner.call(`${h.path}/sync/activity`, 'POST', read)).resolves.toMatchObject({ status: 403 });

  await expect(f.owner.call(`${unsupported}/sync/activity`, 'POST', read)).resolves.toMatchObject({ status: 403 });

  const sync = new OpaqueSync(new Access(resource.db, policy));

  await expect(sync.activity(f.owner.actor, f.target, 'private-resources', read)).rejects.toMatchObject({
    status: 403,
  });
});

it('returns a browser baseline and an empty continuation at the same verified head', async () => {
  const f = await setupActivity();
  const write = push(f.browser, f.primary, { epoch: 2, id: ledgerObject });
  const result = await f.owner.call(`${f.path}/sync/push`, 'POST', { ...write, protocols: [1] });

  expect(result.status).toBe(200);
  const { cursor, checkpoint } = syncPushReceiptSchema.parse(result.body);
  const through = { cursor, checkpoint };
  const initial = await f.activity(through);
  const current = await f.activity(through, f.browser, 2, cursor);

  expect(syncActivityPageSchema.parse(initial.body).events).toMatchObject([{ cursor, proof: { localAgent: false } }]);
  expect(syncActivityPageSchema.parse(current.body)).toEqual({ floor: empty, events: [] });
});

it('cannot prove a partial batch and deletes the proof when compaction reaches the final event', async () => {
  const f = await setupActivity();
  const value = batch(f, empty);
  const result = await f.runtimePush(value);
  const { cursor, checkpoint } = syncPushReceiptSchema.parse(result.body);
  const through = { cursor, checkpoint };
  const head = await membershipHead(f.owner, f.target);
  const envelopes = value.writes.map(({ envelope }) => envelope);
  const state = await signedState(f.browser, head, through, envelopes);

  await expect(f.owner.call(`${f.path}/sync/checkpoint`, 'POST', state)).resolves.toMatchObject({ status: 200 });

  await resource.db
    .update(opaqueEvents)
    .set({ createdAt: new Date(Date.now() - 31 * 86_400_000) })
    .where(eq(opaqueEvents.scopeId, f.target.scopeId));

  const compact = () => f.owner.call(`${f.path}/maintenance`, 'POST', { limit: 1 });

  await expect(compact()).resolves.toMatchObject({ status: 200, body: { events: 1 } });

  await expect(f.proofs()).resolves.toHaveLength(1);

  await expect(f.activity(through, f.browser, 2, 0)).resolves.toMatchObject({
    status: 409,
    body: { error: 'sync_checkpoint_conflict' },
  });

  const retained = await f.activity(through);
  const { events, floor } = syncActivityPageSchema.parse(retained.body);
  const roster = await f.owner.call(`${f.path}/devices`);

  expect(floor.cursor).toBe(1);
  expect(events).toHaveLength(1);

  await expect(
    verifySyncPublish(
      events![0].proof!,
      events!,
      {
        head,
        records: rosterSchema.parse(roster.body).membership.records,
      },
      membershipCrypto,
    ),
  ).resolves.toBe(false);

  await expect(compact()).resolves.toMatchObject({ status: 200, body: { events: 1 } });

  await expect(f.proofs()).resolves.toHaveLength(0);

  await expect(f.activity(through)).resolves.toMatchObject({ status: 200, body: { floor: through, events: null } });
});

it.each(['vault-account', 'vault-activity'] as const)(
  'keeps the other vault traffic available when %s is full',
  async (scope) => {
    const f = await setupActivity();
    const prefix = `${scope}:`;
    const key =
      prefix +
      createHmac('sha256', syntheticPersistenceSecret).update(prefix).update(f.owner.actor.principal.id).digest('hex');
    const counter = { attempts: 60, expiresAt: new Date(Date.now() + 60_000) };

    await resource.db
      .insert(authSchema.rateLimits)
      .values({ key, ...counter })
      .onConflictDoUpdate({ target: authSchema.rateLimits.key, set: counter });

    if (scope === 'vault-account') {
      await expect(f.owner.call(`${f.path}/devices`)).resolves.toMatchObject({ status: 429 });

      await expect(f.activity(empty)).resolves.toMatchObject({ status: 200, body: { events: null } });
    } else {
      await expect(f.activity(empty)).resolves.toMatchObject({ status: 429 });

      await expect(f.owner.call(`${f.path}/devices`)).resolves.toMatchObject({ status: 200 });
    }
  },
);

it.each(['account', 'vault'] as const)('purges proofs on %s deletion', async (kind) => {
  const f = await setupActivity();
  const write = push(f.runtime, f.member, { epoch: 2, id: ledgerObject });

  expect(syncWriteBody(write).protocol).toBe(1);

  await expect(f.runtimePush(write)).resolves.toMatchObject({ status: 200 });

  await expect(f.proofs()).resolves.toHaveLength(1);

  const { tenantId, scopeId } = f.target;

  if (kind === 'account') {
    await resource.db.delete(authSchema.users).where(eq(authSchema.users.id, f.owner.actor.principal.id));
  } else {
    await expect(
      f.owner.call(`/vault/workspaces/${tenantId}/${scopeId}`, 'DELETE', { confirmScopeId: scopeId }),
    ).resolves.toMatchObject({ status: 200 });
  }

  await expect(f.proofs()).resolves.toHaveLength(0);

  await expect(resource.db.select().from(opaqueEvents).where(eq(opaqueEvents.scopeId, scopeId))).resolves.toHaveLength(
    kind === 'account' ? 1 : 0,
  );
});
