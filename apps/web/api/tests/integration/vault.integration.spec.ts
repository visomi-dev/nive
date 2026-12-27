import { randomUUID } from 'node:crypto';

import { vaultSchema } from '@visomi-stack/backend-db';
import { dataEnvelopeSchema, deviceProofSchema, syncBatchSchema, syncPushReceiptSchema } from '@visomi-stack/shared-db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { Access } from '../../src/access/service';
import { OpaqueSync } from '../../src/db/opaque';

import { base, fixture, grant, policy, resource } from './support/persistence';
import {
  pushHead,
  authorize,
  boot,
  bootstrapBody,
  deliver,
  identity,
  membershipHead,
  push,
  request,
  signedPull,
  transition,
  vaultBase,
} from './support/vault';

describe('opaque persistence and key lifecycle over authenticated HTTP and PostgreSQL', () => {
  it('requires a scope role and possession proof; bootstrap is single-use and cannot replace initialized keys', async () => {
    const f = await fixture();

    await expect(
      f.owner.call(`${base(f.tenant)}/children`, 'POST', { kind: 'resource', objectBackup: true }),
    ).resolves.toMatchObject({ status: 503 });

    const device = identity();
    const denied = await f.member.call(`${vaultBase(f.target)}/devices/request`, 'POST', {
      deviceId: device.id,
      keys: device.keys,
    });

    expect(denied.status).toBe(403);
    const proof = await boot(f, device);
    const replayBody = await bootstrapBody(device, proof);

    const replay = await f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', replayBody);

    expect(replay.status).toBe(400);
    const replacement = identity();
    const next = await request(f.owner, f.target, replacement);
    const replaceBody = await bootstrapBody(replacement, next);

    const replace = await f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', replaceBody);

    expect(replace.status).toBe(409);
    const roster = await f.owner.call(`${vaultBase(f.target)}/devices`);

    expect(roster.status).toBe(200);
    expect(roster.body).toMatchObject({ epoch: 1, devices: [{ id: device.id }] });
    const path = `${vaultBase(f.target)}/sync/pull`;
    const read = { protocol: 2, head: { cursor: 0, checkpoint: null } };

    await expect(f.owner.call(path, 'POST', read)).resolves.toMatchObject({
      status: 403,
      body: { error: 'device_approval_required' },
    });

    const empty = await f.owner.call(path, 'POST', signedPull(f.owner.browserAuth.csrf, device, proof.key));

    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ events: [], more: false, head: { cursor: 0, checkpoint: null } });
  });

  it('rejects a signed approval as the primary bootstrap record', async () => {
    const f = await fixture();
    const signer = identity();

    await boot(f, signer);

    const head = await membershipHead(f.owner, f.target);
    const proof = await request(f.owner, f.target, identity());
    const primary = await transition(signer, head, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
    });

    await expect(f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', { primary })).resolves.toMatchObject({
      status: 400,
      body: { error: 'device_proof_invalid' },
    });
  });

  it('burns failed and expired challenges and rejects context substitution', async () => {
    const f = await fixture();
    const device = identity();
    const proof = await request(f.owner, f.target, device);
    const invalidBody = await bootstrapBody(device, {
      ...proof,
      proof: Buffer.alloc(64).toString('base64url'),
    });

    const invalid = await f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', invalidBody);

    expect(invalid.status).toBe(400);
    const replayBody2 = await bootstrapBody(device, proof);

    const replay = await f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', replayBody2);

    expect(replay.status).toBe(400);
    const expired = await request(f.owner, f.target, device);

    await resource.db
      .update(vaultSchema.keyChallenges)
      .set({ expiresAt: new Date(0) })
      .where(eq(vaultSchema.keyChallenges.id, expired.requestId));

    const lateBody = await bootstrapBody(device, expired);

    const late = await f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', lateBody);

    expect(late.status).toBe(400);
    const changed = await request(f.owner, f.target, device);
    const substitutionBody = await bootstrapBody(device, {
      ...changed,
      deviceId: randomUUID(),
    });

    const substitution = await f.owner.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', substitutionBody);

    expect(substitution.status).toBe(400);
  });

  it('requires existing device approval and binds delivery to the proved recipient', async () => {
    const f = await fixture();

    await grant(f, 'manager');

    const first = identity();

    await boot(f, first);

    const head = await membershipHead(f.owner, f.target);
    const second = identity();
    const proof = await request(f.member, f.target, second);
    const body = { kind: 'approve' as const, memberKind: 'device' as const, proof, delivery: deliver(proof) };
    const noAuthorityRecord = await transition(second, head, body);

    const noAuthority = await f.member.call(`${vaultBase(f.target)}/devices/approve`, 'POST', noAuthorityRecord);

    expect(noAuthority.status).toBe(403);
    // Failed approvals consume the challenge; a fresh possession proof is required.
    const fresh = await request(f.member, f.target, second);
    const approvedBody = { ...body, proof: fresh, delivery: deliver(fresh) };
    const approvedRecord = await transition(first, head, approvedBody);

    const approved = await f.owner.call(`${vaultBase(f.target)}/devices/approve`, 'POST', approvedRecord);

    expect(approved.status).toBe(200);
    const fetched = await f.member.call(`${vaultBase(f.target)}/devices/${second.id}/delivery`);

    expect(fetched.status).toBe(200);
    expect(fetched.body).toMatchObject({ payload: { change: approvedBody } });
    const wrongOwner = await f.owner.call(`${vaultBase(f.target)}/devices/${second.id}/delivery`);

    expect(wrongOwner.status).toBe(404);
    const another = await request(f.member, f.target, identity());
    const wrong = { ...body, proof: another, delivery: deliver(another) };

    wrong.delivery.binding.ownerId = f.owner.actor.principal.id;
    const replacedHead = await membershipHead(f.owner, f.target);

    const replacedRecord = await transition(first, replacedHead, wrong);

    const replaced = await f.owner.call(`${vaultBase(f.target)}/devices/approve`, 'POST', replacedRecord);

    expect(replaced.status).toBe(400);
  });

  it('serializes ciphertext writes, exact retries, conflicts, paging, rollback and propagated tombstones', async () => {
    const f = await fixture();
    const first = identity();
    const key = await boot(f, first);
    const value = push(first, key);
    const path = `${vaultBase(f.target)}/sync`;
    const writes = await Promise.all([
      f.owner.call(`${path}/push`, 'POST', value),
      f.owner.call(`${path}/push`, 'POST', value),
    ]);

    expect(writes.map((item) => item.status)).toEqual([200, 200]);
    expect(writes[0].body).toEqual(writes[1].body);
    const head = pushHead(writes[0].body);
    const stale = await f.owner.call(`${path}/push`, 'POST', push(first, key));

    expect(stale.status).toBe(409);
    const tombstone = push(first, key, {
      head,
      epoch: 1,
      revision: 2,
      id: value.writes[0].envelope.context.objectId,
      kind: 'tombstone',
    });
    const deleted = await f.owner.call(`${path}/push`, 'POST', tombstone);

    expect(deleted.status).toBe(200);
    const page = await f.owner.call(
      `${path}/pull`,
      'POST',
      signedPull(f.owner.browserAuth.csrf, first, key.key, {
        protocol: 2,
        head: { cursor: 0, checkpoint: null },
        limit: 1,
      }),
    );

    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ more: true, events: [{ cursor: 1 }] });
    const next = await f.owner.call(
      `${path}/pull`,
      'POST',
      signedPull(f.owner.browserAuth.csrf, first, key.key, { protocol: 2, head }),
    );

    expect(next.body).toMatchObject({
      more: false,
      events: [{ cursor: 2, envelope: { context: { kind: 'tombstone' } } }],
    });
    const rollback = await f.owner.call(
      `${path}/pull`,
      'POST',
      signedPull(f.owner.browserAuth.csrf, first, key.key, {
        protocol: 2,
        head: { cursor: 3, checkpoint: head.checkpoint },
      }),
    );

    expect(rollback.status).toBe(409);
    const forged = await f.owner.call(
      `${path}/pull`,
      'POST',
      signedPull(f.owner.browserAuth.csrf, first, key.key, {
        protocol: 2,
        head: { cursor: 1, checkpoint: Buffer.alloc(32).toString('base64url') },
      }),
    );

    expect(forged.status).toBe(409);
    const [stored] = await resource.db
      .select()
      .from(vaultSchema.opaqueUnits)
      .where(eq(vaultSchema.opaqueUnits.id, value.writes[0].envelope.context.objectId));

    expect(JSON.stringify(stored)).not.toContain('Synthetic secret payload');
    expect(dataEnvelopeSchema.parse(stored.envelope).context.kind).toBe('tombstone');
  });

  it('rejects sync v1 and preserves the v2 receipt and history across an exact retry', async () => {
    const f = await fixture();
    const device = identity();
    const proof = await boot(f, device);
    const path = `${vaultBase(f.target)}/sync`;
    const outbox = syncBatchSchema.parse(JSON.parse(JSON.stringify(push(device, proof))));
    const { expectedRevision, envelope } = outbox.writes[0];
    const old = { protocol: 1, operationId: outbox.operationId, expectedRevision, head: outbox.head, envelope };
    const authorization = authorize(device, proof.key, 1, 'sync', { body: old, operationId: old.operationId });

    await expect(f.owner.call(`${path}/push`, 'POST', { ...old, authorization })).resolves.toMatchObject({
      status: 400,
      body: { error: 'sync_protocol_unsupported' },
    });

    const pullV1 = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [1], head: outbox.head });

    await expect(f.owner.call(`${path}/pull`, 'POST', pullV1)).resolves.toMatchObject({
      status: 400,
      body: { error: 'sync_protocol_unsupported' },
    });

    const sync = new OpaqueSync(new Access(resource.db, policy));

    await expect(sync.read(f.owner.actor, f.target, 'private-resources', pullV1)).rejects.toMatchObject({
      status: 400,
      code: 'sync_protocol_unsupported',
    });

    await expect(f.owner.call(`${path}/pull`, 'POST')).resolves.toMatchObject({
      status: 400,
      body: { error: 'request_invalid' },
    });

    await expect(f.owner.call(`${path}/pull`, 'POST', { protocols: [], head: outbox.head })).resolves.toMatchObject({
      status: 400,
      body: { error: 'request_invalid' },
    });

    const v2Offer = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [2], head: outbox.head });

    await expect(f.owner.call(`${path}/pull`, 'POST', { ...v2Offer, protocols: [2, 3] })).resolves.toMatchObject({
      status: 400,
      body: { error: 'device_proof_invalid' },
    });

    const oldEnvelope = { ...envelope, version: 1 };

    await expect(
      f.owner.call(`${path}/push`, 'POST', {
        ...outbox,
        writes: [{ expectedRevision, envelope: oldEnvelope }],
      }),
    ).resolves.toMatchObject({ status: 400, body: { error: 'request_invalid' } });

    const first = await f.owner.call(`${path}/push`, 'POST', outbox);

    expect(first.status).toBe(200);
    const { cursor, checkpoint } = syncPushReceiptSchema.parse(first.body);
    const head = { cursor, checkpoint };

    expect(head.cursor).toBe(1);

    await expect(f.owner.call(`${path}/push`, 'POST', outbox)).resolves.toMatchObject({ status: 200, body: head });

    const retried = await f.owner.call(`${path}/push`, 'POST', outbox);

    expect(retried.status).toBe(200);
    expect(retried.body).toEqual({ ...head, protocol: 2 });

    const read = signedPull(f.owner.browserAuth.csrf, device, proof.key, { protocols: [2, 1], head: outbox.head });
    const page = await f.owner.call(`${path}/pull`, 'POST', read);

    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      protocol: 2,
      head,
      events: [{ ...head, previousCheckpoint: null, envelope }],
      more: false,
    });
  });

  it('blocks old generations throughout an interrupted rotation and commits all deliveries atomically', async () => {
    const f = await fixture();
    const first = identity();
    const key = await boot(f, first);
    const second = identity();
    const proof = await request(f.owner, f.target, second);
    const path = `${vaultBase(f.target)}/devices`;
    const addedHead = await membershipHead(f.owner, f.target);

    const addedRecord = await transition(first, addedHead, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
    });

    const added = await f.owner.call(`${path}/approve`, 'POST', addedRecord);

    expect(added.status).toBe(200);
    const revokedHead = await membershipHead(f.owner, f.target);

    const revokedRecord = await transition(first, revokedHead, { kind: 'revoke', deviceIds: [second.id] });

    const revoked = await f.owner.call(`${path}/revoke`, 'POST', revokedRecord);

    expect(revoked.status).toBe(200);
    const offline = await f.owner.call(`${vaultBase(f.target)}/sync/push`, 'POST', push(second, key, { epoch: 3 }));

    expect(offline.status).toBe(403);
    const locked = await membershipHead(f.owner, f.target);
    const failedRecord = await transition(first, locked, { kind: 'rotate', deliveries: [deliver(proof, 2)] });

    const failed = await f.owner.call(`${path}/rotate`, 'POST', failedRecord);

    expect(failed.status).toBe(400);
    const roster = await f.owner.call(path);

    expect(roster.body).toMatchObject({ phase: 'rotating', key: { generation: 1 }, epoch: 3 });
    const complete = await transition(first, locked, {
      kind: 'rotate',
      deliveries: [deliver(key, 2, Buffer.alloc(32, 9))],
    });
    const rotated = await f.owner.call(`${path}/rotate`, 'POST', complete);

    expect(rotated.status).toBe(200);
    const stale = await f.owner.call(`${vaultBase(f.target)}/sync/push`, 'POST', push(first, key, { epoch: 4 }));

    expect(stale.status).toBe(409);
    const fresh = await f.owner.call(
      `${vaultBase(f.target)}/sync/push`,
      'POST',
      push(first, key, {
        epoch: 4,
        revision: 1,
        id: randomUUID(),
        kind: 'record',
        generation: 2,
        rawDataKey: Buffer.alloc(32, 9),
      }),
    );

    expect(fresh.status).toBe(200);
    const replay = await f.owner.call(`${path}/rotate`, 'POST', complete);

    expect(replay.status).toBe(409);
  });

  it('invalidates key devices on membership and role changes and never resurrects them on rejoin', async () => {
    const f = await fixture();

    await grant(f, 'manager');

    const first = identity();

    await boot(f, first);

    const second = identity();
    const proof = await request(f.member, f.target, second);
    const approvedHead = await membershipHead(f.owner, f.target);

    const approvedRecord2 = await transition(first, approvedHead, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
    });

    const approved = await f.owner.call(`${vaultBase(f.target)}/devices/approve`, 'POST', approvedRecord2);

    expect(approved.status).toBe(200);

    await grant(f, 'blocked');

    const denied = await f.member.call(`${vaultBase(f.target)}/devices/${second.id}/delivery`);

    expect(denied.status).toBe(403);

    await grant(f, 'manager');

    const old = await f.member.call(`${vaultBase(f.target)}/devices/${second.id}/delivery`);

    expect(old.status).toBe(404);
    const [registry] = await resource.db
      .select()
      .from(vaultSchema.keyScopes)
      .where(
        and(eq(vaultSchema.keyScopes.tenantId, f.target.tenantId), eq(vaultSchema.keyScopes.scopeId, f.target.scopeId)),
      );

    expect(registry.phase).toBe('rotating');
    const remove = await f.owner.call(`${base(f.tenant)}/members`, 'PUT', {
      userId: f.member.actor.principal.id,
      active: false,
    });

    expect(remove.status).toBe(200);
    expect(deviceProofSchema.safeParse(proof).success).toBe(true);
  });
});
