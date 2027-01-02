import { randomUUID } from 'node:crypto';

import { createHouseholdLedger, diffHouseholdLedger, householdMonth, readHouseholdLedger } from '@nive/household';
import { householdDirectorySchema, householdLedgerObjectId, householdRemovalSchema } from '@nive/household/access';
import { authSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  createOperationId,
  syncBatchBody,
  syncCheckpointMessage,
  syncPageSchema,
  syncPushReceiptSchema,
  syncRecoverySchema,
  syncStateUnit,
  retentionDayMs,
  type SyncHead,
} from '@visomi-stack/shared-db';
// Decode each member’s encrypted pull with the production browser cipher.
// eslint-disable-next-line @nx/enforce-module-boundaries
import { WebCryptoCipher } from '@visomi-stack/web-frontend-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { denied, fresh, household, joinHousehold } from './support/household';
import { enableBackupObjects, fixture, policy, resource } from './support/persistence';
import { recoveryCopyFixture } from './support/recovery';
import {
  authorize,
  boot,
  identity,
  vaultBase,
  deliver,
  digest,
  membershipHead,
  push,
  signedPull,
  signedState,
  request,
  transition,
} from './support/vault';

enableBackupObjects((objects) => objects);

function batch(
  signer: Parameters<typeof push>[0],
  proof: Parameters<typeof push>[1],
  head: SyncHead,
  epoch: number,
  inputs: NonNullable<Parameters<typeof push>[2]>[],
) {
  let position = head;
  const writes = inputs.map((options) => {
    const { envelope, expectedRevision } = push(signer, proof, { ...options, head: position }).writes[0];
    const cursor = position.cursor + 1;

    position = { cursor, checkpoint: digest(syncCheckpointMessage(cursor, position.checkpoint, envelope)) };

    return { envelope, expectedRevision };
  });
  const operationId = createOperationId(crypto);
  const body = { protocol: 2 as const, householdBlocks: true as const, operationId, writes, head };

  return {
    ...body,
    authorization: authorize(signer, proof.key, epoch, 'sync', { body: syncBatchBody(body), operationId }),
  };
}

function receiptHead(body: unknown): SyncHead {
  const { cursor, checkpoint } = syncPushReceiptSchema.parse(body);

  return { cursor, checkpoint };
}

it('allows an enrolled member to publish changed blocks and fences a losing concurrent batch', async () => {
  const room = await household();
  const { owner, member, outsider, path, signer, first, target } = room;
  const empty = { cursor: 0, checkpoint: null };
  const block = randomUUID();
  const root = householdLedgerObjectId;
  const publish = (client: typeof owner, value: ReturnType<typeof batch>) =>
    client.call(`${path}/sync/push`, 'POST', value);
  const pull = async () => {
    const result = await owner.call(`${path}/sync/pull`, 'POST', signedPull(owner.browserAuth.csrf, signer, first.key));

    return syncPageSchema.parse(result.body).head;
  };

  // The published agent and already-open apps need both capability fields to write to a Household.
  await expect(owner.call(`${path}/devices`)).resolves.toMatchObject({
    status: 200,
    body: { household: true, householdBlocks: true, householdAccounts: true },
  });

  await expect(outsider.call(`${path}/devices`)).resolves.toMatchObject(denied);

  const invalid = batch(signer, first, empty, 1, [{ id: block }, { id: root, revision: 2 }]);

  await expect(publish(owner, invalid)).resolves.toMatchObject({ status: 409 });

  await expect(pull()).resolves.toEqual(empty);

  const create = batch(signer, first, empty, 1, [{ id: block }, { id: root }]);

  await expect(publish(outsider, create)).resolves.toMatchObject(denied);

  const initial = await publish(owner, create);

  expect(initial.status).toBe(200);

  await expect(publish(owner, create)).resolves.toEqual(initial);

  const head = receiptHead(initial.body);
  const enrollment = await joinHousehold(room, member);
  const joined = await membershipHead(owner, target);
  const { epoch } = joined.pin;
  const newBlock = randomUUID();
  const replacement = batch(enrollment.device, enrollment.proof, head, epoch, [
    { id: newBlock },
    { id: block, kind: 'tombstone', revision: 2 },
    { id: root, revision: 2 },
  ]);
  const competing = batch(signer, first, head, epoch, [{ id: root, revision: 2 }]);
  const results = await Promise.all([publish(member, replacement), publish(owner, competing)]);

  const successes = results.filter(({ status }) => status === 200);
  const loser = results.findIndex(({ status }) => status !== 200);

  expect(successes).toHaveLength(1);
  // A competing upload can reserve S3 before the stream's head moves.
  expect([409, 503]).toContain(results[loser].status);

  const retryAtOldHead = loser === 0 ? publish(member, replacement) : publish(owner, competing);
  const rejected = await retryAtOldHead;

  expect(rejected).toMatchObject({ status: 409, body: { error: 'sync_conflict' } });

  const winner = receiptHead(successes[0].body);
  const rows = await resource.db
    .select()
    .from(vaultSchema.opaqueUnits)
    .where(eq(vaultSchema.opaqueUnits.scopeId, target.scopeId));

  expect(rows.find(({ id }) => id === root)?.revision).toBe(2);
  expect(rows.some(({ id }) => id === newBlock)).toBe(results[0].status === 200);
  expect(rows.find(({ id }) => id === block)?.tombstone).toBe(results[0].status === 200);

  const retry = batch(signer, first, winner, epoch, [{ id: root, revision: 3 }]);
  const saved = await publish(owner, retry);

  expect(saved.status).toBe(200);
  const latest = receiptHead(saved.body);
  const deleteRoot = batch(signer, first, latest, epoch, [{ id: root, kind: 'tombstone', revision: 4 }]);

  await expect(publish(owner, deleteRoot)).resolves.toMatchObject(denied);

  const roster = await owner.call(room.access);
  const directory = householdDirectorySchema.parse(roster.body);
  const memberId = directory.members.find(({ role }) => role === 'member')!.id;
  const removal = `${room.access}/members/${memberId}`;

  await resource.db.delete(authSchema.rateLimits);

  const review = await owner.call(`${removal}/removal`);
  const decision = householdRemovalSchema.parse(review.body);
  const membership = await membershipHead(owner, target);
  const revoke = await transition(signer, membership, { kind: 'revoke', deviceIds: decision.ids });
  const revoked = await owner.call(`${removal}/remove`, 'POST', revoke);

  expect(revoked.status).toBe(200);

  await expect(publish(member, replacement)).resolves.toMatchObject(denied);

  const rotating = await membershipHead(owner, target);
  const rotate = await transition(signer, rotating, { kind: 'rotate', deliveries: [deliver(first, 2)] });

  await expect(owner.call(`${path}/devices/rotate`, 'POST', rotate)).resolves.toMatchObject({ status: 200 });

  const limit = policy.domains.find(({ domain }) => domain === 'private-resources')!.quotas.maxScopeBytes;

  await resource.db.update(vaultSchema.opaqueUnits).set({ bytes: limit }).where(eq(vaultSchema.opaqueUnits.id, root));

  const rotated = await membershipHead(owner, target);
  const currentProof = { ...first, key: rotated.key };

  await expect(
    publish(owner, batch(signer, currentProof, latest, rotated.pin.epoch, [{ id: randomUUID() }])),
  ).resolves.toMatchObject({
    status: 413,
    body: { error: 'quota_exceeded' },
  });

  await expect(
    owner.call(`/vault/workspaces/${target.tenantId}/${target.scopeId}`, 'DELETE', {
      confirmScopeId: target.scopeId,
    }),
  ).resolves.toMatchObject({ status: 200 });
});

it('syncs the same large Household totals to both members', async () => {
  const room = await household();
  const { owner, member, path, signer, first, target } = room;
  const enrollment = await joinHousehold(room, member);
  const {
    pin: { epoch },
  } = await membershipHead(owner, target);
  const payer = { id: owner.actor.principal.id, name: 'Synthetic owner' };
  const memberId = member.actor.principal.id;
  const month = '2026-12';
  const original = createHouseholdLedger('MXN', payer);
  const date = `${month}-01`;
  const ledger = {
    ...original,
    version: 3 as const,
    members: [payer, { id: memberId, name: 'Synthetic member' }],
    expenses: Array.from({ length: 5200 }, () => ({
      id: randomUUID(),
      date,
      payerId: payer.id,
      description: 'Synthetic purchase',
      amountMinor: '150',
    })),
    contributions: Array.from({ length: 800 }, () => ({
      id: randomUUID(),
      date,
      memberId,
      note: 'Synthetic contribution',
      amountMinor: '250',
    })),
  };
  const plan = diffHouseholdLedger(undefined, ledger, 0, randomUUID);
  let head: SyncHead = { cursor: 0, checkpoint: null };

  for (const writes of [...plan.stage, plan.publish]) {
    const result = await owner.call(
      `${path}/sync/push`,
      'POST',
      batch(
        signer,
        first,
        head,
        epoch,
        writes.map(({ objectId, text, expectedRevision }) => ({
          id: objectId,
          plaintext: Buffer.from(text),
          revision: expectedRevision + 1,
        })),
      ),
    );

    expect(result.status).toBe(200);
    head = receiptHead(result.body);
  }

  const cipher = new WebCryptoCipher(crypto);
  const key = await cipher.importDataKey(Buffer.alloc(32, 7));
  const decoder = new TextDecoder();

  const totals = async (reader: typeof owner, device: typeof signer, proof: typeof first) => {
    const units = new Map<string, { text: string; revision: number }>();
    let position: SyncHead = { cursor: 0, checkpoint: null };

    while (position.cursor < head.cursor) {
      const response = await reader.call(
        `${path}/sync/pull`,
        'POST',
        signedPull(reader.browserAuth.csrf, device, proof.key, { protocol: 2, head: position }, { epoch }),
      );

      expect(response.status).toBe(200);

      const page = syncPageSchema.parse(response.body);

      expect(page.head.cursor).toBeGreaterThan(position.cursor);

      for (const { envelope } of page.events) {
        const { objectId, revision } = envelope.context;
        const bytes = await cipher.open(key, envelope.context, envelope);

        units.set(objectId, { text: decoder.decode(bytes), revision });
      }

      position = page.head;
    }

    const loaded = await readHouseholdLedger(units.get(householdLedgerObjectId)!.text, async (id) => units.get(id));

    expect(loaded.expenses).toHaveLength(ledger.expenses.length);
    expect(loaded.contributions).toHaveLength(ledger.contributions.length);

    return householdMonth(loaded, month);
  };

  const ownerTotals = await totals(owner, signer, first);

  expect(ownerTotals).toMatchObject({ spentMinor: '780000', contributedMinor: '200000' });

  await expect(totals(member, enrollment.device, enrollment.proof)).resolves.toEqual(ownerTotals);
}, 30_000);

it('restores the root and its blocks from an object-backed checkpoint after compaction', async () => {
  const { owner, path, signer, first, target } = await household();
  const start = { cursor: 0, checkpoint: null };
  const initial = batch(signer, first, start, 1, [{ id: randomUUID() }, { id: householdLedgerObjectId }]);
  const published = await owner.call(`${path}/sync/push`, 'POST', initial);

  expect(published.status).toBe(200);
  const head = receiptHead(published.body);
  const membership = await membershipHead(owner, target);
  const envelopes = initial.writes.map(({ envelope }) => envelope);
  const checkpoint = await signedState(signer, membership, head, envelopes);

  await expect(owner.call(`${path}/sync/checkpoint`, 'POST', checkpoint)).resolves.toMatchObject({ status: 200 });

  await resource.db
    .update(vaultSchema.opaqueEvents)
    .set({ createdAt: new Date(Date.now() - 31 * retentionDayMs) })
    .where(eq(vaultSchema.opaqueEvents.scopeId, target.scopeId));

  await expect(owner.call(`${path}/maintenance`, 'POST', { limit: 2 })).resolves.toMatchObject({
    status: 200,
    body: { events: 2 },
  });

  const backup = identity(signer.encryption);
  const backupProof = await request(owner, target, backup);
  const backupApproval = await transition(signer, membership, {
    kind: 'approve',
    memberKind: 'recovery',
    proof: backupProof,
    delivery: deliver(backupProof),
  });
  const recoveryCopy = recoveryCopyFixture(backupApproval, signer.keys.signing);
  const headers = await fresh(owner);

  await expect(
    owner.call(`${path}/devices/approve`, 'POST', { ...backupApproval, recoveryCopy }, headers),
  ).resolves.toMatchObject({ status: 200 });

  const linked = identity();
  const linkedProof = await request(owner, target, linked);
  const beforeLink = await membershipHead(owner, target);
  const linkedApproval = await transition(backup, beforeLink, {
    kind: 'approve',
    memberKind: 'device',
    proof: linkedProof,
    delivery: deliver(linkedProof),
  });

  await expect(owner.call(`${path}/devices/approve`, 'POST', linkedApproval, headers)).resolves.toMatchObject({
    status: 200,
  });

  const linkedHead = await membershipHead(owner, target);
  const restored = await owner.call(
    `${path}/sync/pull`,
    'POST',
    signedPull(
      owner.browserAuth.csrf,
      linked,
      linkedHead.key,
      {
        protocols: [2],
        head: start,
        signedState: true,
      },
      { epoch: linkedHead.pin.epoch },
    ),
  );

  expect(restored.status).toBe(200);
  expect(syncRecoverySchema.parse(restored.body)).toMatchObject({
    floor: head,
    units: expect.arrayContaining(envelopes.map(syncStateUnit)),
  });
});

it('rejects the Household batch marker outside a Household even while the switch is on', async () => {
  const f = await fixture();
  const signer = identity();
  const first = await boot(f, signer);
  const value = batch(signer, first, { cursor: 0, checkpoint: null }, 1, [{ id: householdLedgerObjectId }]);

  await expect(f.owner.call(`${vaultBase(f.target)}/sync/push`, 'POST', value)).resolves.toMatchObject(denied);
});
