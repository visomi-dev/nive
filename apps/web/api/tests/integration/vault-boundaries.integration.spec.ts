import { randomUUID } from 'node:crypto';

import { vaultSchema } from '@visomi-stack/backend-db';
import {
  syncBatchBody,
  syncWatchBody,
  vaultPolicy,
  legacyVaultProduct,
  type CryptoScope,
  type ProductPolicy,
} from '@visomi-stack/shared-db';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { Access } from '../../src/access/service';
import { KeyDevices } from '../../src/db/devices';
import { requiredHistoryGenerations } from '../../src/db/device-history';
import { OpaqueSync } from '../../src/db/opaque';
import { VaultAccess } from '../../src/db/vault-access';
import { createVaultWatch } from '../../src/db/vault-watch';

import { base, fixture, grant, resource } from './support/persistence';
import {
  pushHead,
  authorize,
  boot,
  bootstrapBody,
  membershipHead,
  transition,
  deliver,
  domain,
  identity,
  prove,
  push,
  request,
  signedPull,
  vaultBase,
  type Identity,
} from './support/vault';

const resign = (device: Identity, value: ReturnType<typeof push>) => {
  const { authorization, ...body } = value;

  return {
    ...body,
    authorization: authorize(device, authorization.key, authorization.epoch, authorization.action, {
      body: syncBatchBody(body),
      target: authorization.target,
      operationId: body.operationId,
    }),
  };
};

describe('ciphertext API authorization and bounded failure states', () => {
  it.each([
    ['tenant', 'tenant'],
    ['group', 'tenant'],
    ['group', 'group'],
    ['resource', 'tenant'],
    ['resource', 'group'],
    ['resource', 'resource'],
  ] as const)('authorizes a %s target with a %s key', async (scope, keyScope) => {
    const f = await fixture();
    const policy = structuredClone(vaultPolicy(legacyVaultProduct));

    Object.assign(policy.domains[1], { keyScope });
    policy.domains[1].authorization.scope = scope;
    const access = new Access(resource.db, policy);
    const vault = new VaultAccess(access);
    const tenant = await access.createTenant(f.owner.actor);
    const group = await access.createScope(f.owner.actor, tenant, { kind: 'group' });
    const child = await access.createScope(f.owner.actor, group, { kind: 'resource' });
    const scopes = { tenant, group, resource: child };
    const target = scopes[scope];
    const keyTarget = scopes[keyScope];
    const devices = new KeyDevices(access);
    const device = identity();
    const challenge = await devices.request(f.owner.actor, keyTarget, domain, {
      deviceId: device.id,
      keys: device.keys,
    });
    const proof = prove(device, challenge);
    const bootstrap = await bootstrapBody(device, proof);

    await devices.bootstrap(f.owner.actor, keyTarget, domain, bootstrap);

    const scopeIdentity = (entry: typeof target) =>
      access.withScope(f.owner.actor, entry, 'read', async (context) => vault.identity(context));
    const targetIdentity = await scopeIdentity(target);
    const session = { id: f.owner.actor.sessionId, user: f.owner.actor.principal, csrf: f.owner.browserAuth.csrf };
    const sync = new OpaqueSync(access);
    const watch = createVaultWatch(resource.db, policy);
    const write = push(device, proof, { target: targetIdentity });
    const read = signedPull(session.csrf, device, proof.key, undefined, { target: targetIdentity });
    const watchProof = authorize(device, proof.key, 1, 'sync', {
      target: targetIdentity,
      body: syncWatchBody(session.csrf),
    });

    await expect(sync.write(f.owner.actor, target, domain, write)).resolves.toMatchObject({ cursor: 1 });

    await expect(sync.read(f.owner.actor, target, domain, read, session.csrf)).resolves.toMatchObject({
      events: [{ envelope: write.writes[0].envelope }],
    });

    const history = await access.withScope(f.owner.actor, keyTarget, 'read', (context) =>
      requiredHistoryGenerations(context, { ...proof.key, generation: 2 }),
    );

    expect(history).toEqual([1]);

    await expect(watch(session, watchProof)).resolves.toEqual({
      scopeId: target.scopeId,
      keyScopeId: keyTarget.scopeId,
      domain,
    });

    if (scope === 'tenant' || scope === keyScope) {
      return;
    }

    const sibling = await access.createScope(f.owner.actor, scope === 'group' ? tenant : group, { kind: scope });
    const siblingIdentity: CryptoScope = await scopeIdentity(sibling);

    await expect(sync.read(f.owner.actor, sibling, domain, read, session.csrf)).rejects.toMatchObject({
      code: 'device_state_conflict',
    });

    await expect(sync.write(f.owner.actor, sibling, domain, write)).rejects.toMatchObject({
      code: 'device_state_conflict',
    });

    await expect(watch(session, { ...watchProof, target: siblingIdentity })).rejects.toMatchObject({
      code: 'device_proof_invalid',
    });

    const siblingRead = signedPull(session.csrf, device, proof.key, undefined, { target: siblingIdentity });

    await expect(sync.read(f.owner.actor, sibling, domain, siblingRead, session.csrf)).resolves.toMatchObject({
      events: [],
    });

    const limited = new OpaqueSync(access, undefined, undefined, 1);

    await expect(
      limited.write(f.owner.actor, sibling, domain, push(device, proof, { target: siblingIdentity })),
    ).rejects.toMatchObject({ code: 'nonce_budget_exhausted' });
  });

  it('counts concurrent inline writers, preserves exact receipts, and resets only on signed rotation', async () => {
    const f = await fixture();
    const first = identity();
    const proof = await boot(f, first);
    const second = identity(first.encryption);
    const peer = await request(f.owner, f.target, second);
    const head = await membershipHead(f.owner, f.target);
    const approve = await transition(first, head, {
      kind: 'approve',
      memberKind: 'device',
      proof: peer,
      delivery: deliver(peer),
    });
    const path = `${vaultBase(f.target)}/devices`;

    await expect(f.owner.call(`${path}/approve`, 'POST', approve)).resolves.toMatchObject({ status: 200 });

    const sync = new OpaqueSync(new Access(resource.db, vaultPolicy(legacyVaultProduct)), undefined, undefined, 2);
    const write = (value: ReturnType<typeof push>) => sync.write(f.owner.actor, f.target, domain, value);
    const current = await membershipHead(f.owner, f.target);
    const nextKey = Buffer.alloc(32, 8);
    const rotation = await transition(first, current, {
      kind: 'rotate',
      deliveries: [deliver(proof, 2, nextKey), deliver(peer, 2, nextKey)],
    });

    await expect(f.owner.call(`${path}/rotate`, 'POST', rotation)).resolves.toMatchObject({
      status: 409,
      body: { error: 'rotation_not_required' },
    });

    const contenders = [first, second].map((device) => push(device, proof, { epoch: 2 }));
    const settled = await Promise.allSettled(contenders.map(write));
    const winner = settled.findIndex((outcome) => outcome.status === 'fulfilled');
    const loser = 1 - winner;
    const committed = settled[winner];

    expect(settled[loser]).toMatchObject({ status: 'rejected', reason: { code: 'sync_conflict' } });

    if (committed?.status !== 'fulfilled') {
      throw new Error('Expected a committed inline write');
    }

    await expect(write(contenders[winner])).resolves.toEqual(committed.value);

    const writers = [first, second];
    const rebased = push(writers[loser], proof, {
      epoch: 2,
      head: pushHead(committed.value),
      id: contenders[loser].writes[0].envelope.context.objectId,
    });
    const receipt = await write(rebased);

    expect(receipt.cursor).toBe(2);

    await expect(write(rebased)).resolves.toEqual(receipt);

    await expect(write(push(first, proof, { epoch: 2, head: pushHead(receipt) }))).rejects.toMatchObject({
      code: 'nonce_budget_exhausted',
    });

    const csrf = f.owner.browserAuth.csrf;
    const pull = signedPull(
      csrf,
      first,
      proof.key,
      { protocols: [2], head: pushHead(receipt), writerState: true },
      { epoch: 2 },
    );

    await expect(sync.read(f.owner.actor, f.target, domain, pull, csrf)).resolves.toMatchObject({
      writerAccepted: 1,
      events: [],
    });

    await expect(f.owner.call(`${path}/rotate`, 'POST', rotation)).resolves.toMatchObject({
      status: 200,
      body: { generation: 2, phase: 'ready' },
    });

    await expect(
      write(push(first, proof, { epoch: 3, generation: 2, head: pushHead(receipt), rawDataKey: nextKey })),
    ).resolves.toMatchObject({
      cursor: 3,
    });
  });

  it('rechecks recipient membership/grants, preserves identical roles and returns only declared policy metadata', async () => {
    const f = await fixture();
    const access = new Access(resource.db, vaultPolicy(legacyVaultProduct));

    await expect(
      access.withScope(f.owner.actor, f.target, 'share', (context) =>
        access.requireRecipient(context, f.outsider.actor.principal.id),
      ),
    ).rejects.toMatchObject({ code: 'scope_access_denied' });

    await expect(
      access.withScope(f.owner.actor, f.target, 'share', (context) =>
        access.requireRecipient(context, f.member.actor.principal.id),
      ),
    ).rejects.toMatchObject({ code: 'scope_access_denied' });

    await grant(f, 'blocked');

    await expect(
      access.withScope(f.owner.actor, f.target, 'share', (context) =>
        access.requireRecipient(context, f.member.actor.principal.id),
      ),
    ).rejects.toMatchObject({ code: 'scope_access_denied' });

    await grant(f, 'manager');

    await grant(f, 'manager');

    const uninitialized = await f.owner.call(`${vaultBase(f.target)}/devices`);

    expect(uninitialized.status).toBe(409);
    const metadata = await f.owner.call('/vault/policy');

    expect(metadata.status).toBe(200);
    expect(metadata.body).toMatchObject({ policy: vaultPolicy(legacyVaultProduct) });
    const candidate = identity();
    const unauthorizedBootstrap = await request(f.member, f.target, candidate);
    const deniedBody = await bootstrapBody(candidate, unauthorizedBootstrap);

    const denied = await f.member.call(`${vaultBase(f.target)}/devices/bootstrap`, 'POST', deniedBody);

    expect(denied.status).toBe(403);
  });

  it('bounds enrollment challenges, rejects unavailable deliveries and keeps rotation barriers during enrollment', async () => {
    const f = await fixture();
    const first = identity();
    const proof = await boot(f, first);
    const future = new Date(Date.now() + 300_000);
    const { proof: _signature, ...challenge } = proof;

    await resource.db.insert(vaultSchema.keyChallenges).values(
      Array.from({ length: 32 }, () => ({
        tenantId: f.target.tenantId,
        scopeId: f.target.scopeId,
        domain,
        id: randomUUID(),
        ownerId: proof.ownerId,
        value: challenge,
        expiresAt: future,
      })),
    );

    const limited = await f.owner.call(`${vaultBase(f.target)}/devices/request`, 'POST', {
      deviceId: first.id,
      keys: first.keys,
    });

    expect(limited.status).toBe(429);
    const missing = await f.owner.call(`${vaultBase(f.target)}/devices/${first.id}/delivery`);

    expect(missing.status).toBe(404);
    const revokeHead = await membershipHead(f.owner, f.target);

    const revoke = await transition(first, revokeHead, {
      kind: 'revoke',
      deviceIds: [randomUUID()],
    });
    const notFound = await f.owner.call(`${vaultBase(f.target)}/devices/revoke`, 'POST', revoke);

    expect(notFound.status).toBe(400);

    await resource.db
      .update(vaultSchema.keyScopes)
      .set({ phase: 'rotating' })
      .where(eq(vaultSchema.keyScopes.tenantId, f.target.tenantId));

    const blocked = await f.owner.call(`${vaultBase(f.target)}/devices/request`, 'POST', {
      deviceId: first.id,
      keys: first.keys,
    });

    expect(blocked.status).toBe(409);
  });

  it('checks the roster quota and stops approval after a concurrent rotation starts', async () => {
    const f = await fixture();
    const first = identity();

    await boot(f, first);

    const head = await membershipHead(f.owner, f.target);
    const next = identity();
    const proof = await request(f.owner, f.target, next);
    const body = { kind: 'approve' as const, memberKind: 'device' as const, proof, delivery: deliver(proof) };
    const [device] = await resource.db
      .select()
      .from(vaultSchema.keyDevices)
      .where(eq(vaultSchema.keyDevices.id, first.id));

    await resource.db
      .insert(vaultSchema.keyDevices)
      .values(Array.from({ length: 63 }, () => ({ ...device, id: randomUUID() })));

    const quotaRecord = await transition(first, head, body);

    const quota = await f.owner.call(`${vaultBase(f.target)}/devices/approve`, 'POST', quotaRecord);

    expect(quota.status).toBe(413);
    const fresh = await request(f.owner, f.target, next);
    const pending = { ...body, proof: fresh, delivery: deliver(fresh) };

    await resource.db
      .update(vaultSchema.keyScopes)
      .set({ phase: 'rotating' })
      .where(eq(vaultSchema.keyScopes.tenantId, f.target.tenantId));

    const blockedRecord = await transition(first, head, pending);

    const blocked = await f.owner.call(`${vaultBase(f.target)}/devices/approve`, 'POST', blockedRecord);

    expect(blocked.status).toBe(409);
  });

  it('rejects duplicate rotation recipients, exhausted generations and stale restored deliveries', async () => {
    const f = await fixture();
    const first = identity();
    const key = await boot(f, first);
    const extra = identity();
    const proof = await request(f.owner, f.target, extra);
    const path = `${vaultBase(f.target)}/devices`;
    const approvedHead = await membershipHead(f.owner, f.target);

    const approved = await transition(first, approvedHead, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
    });

    await expect(f.owner.call(`${path}/approve`, 'POST', approved)).resolves.toMatchObject({ status: 200 });

    const temporary = identity();
    const disposable = await request(f.owner, f.target, temporary);
    const acceptHead = await membershipHead(f.owner, f.target);

    const accept = await transition(first, acceptHead, {
      kind: 'approve',
      memberKind: 'device',
      proof: disposable,
      delivery: deliver(disposable),
    });

    await expect(f.owner.call(`${path}/approve`, 'POST', accept)).resolves.toMatchObject({ status: 200 });

    const revokeHead2 = await membershipHead(f.owner, f.target);

    const revoke = await transition(first, revokeHead2, {
      kind: 'revoke',
      deviceIds: [temporary.id],
    });

    await expect(f.owner.call(`${path}/revoke`, 'POST', revoke)).resolves.toMatchObject({ status: 200 });

    const head = await membershipHead(f.owner, f.target);
    const duplicate = await transition(first, head, { kind: 'rotate', deliveries: [deliver(key, 2), deliver(key, 2)] });
    const incomplete = await transition(first, head, { kind: 'rotate', deliveries: [deliver(key, 2)] });

    await expect(f.owner.call(`${path}/rotate`, 'POST', duplicate)).resolves.toMatchObject({ status: 400 });

    await expect(f.owner.call(`${path}/rotate`, 'POST', incomplete)).resolves.toMatchObject({ status: 400 });

    await resource.db
      .update(vaultSchema.keyScopes)
      .set({ generation: 2_147_483_647 })
      .where(eq(vaultSchema.keyScopes.tenantId, f.target.tenantId));

    const exhausted = await f.owner.call(`${path}/rotate`, 'POST', incomplete);

    expect(exhausted.status).toBe(409);
    const stale = await f.owner.call(`${vaultBase(f.target)}/devices/${extra.id}/delivery`);

    expect(stale.status).toBe(409);
  });

  it('rejects unapproved devices, changed idempotency payloads, bad revisions and wrong signed context', async () => {
    const f = await fixture();
    const first = identity();
    const key = await boot(f, first);
    const path = `${vaultBase(f.target)}/sync/push`;
    const unknown = await f.owner.call(path, 'POST', push(identity(), key));

    expect(unknown.status).toBe(403);
    const value = push(first, key);
    const badAction = await f.owner.call(path, 'POST', {
      ...value,
      authorization: { ...value.authorization, epoch: 2 },
    });

    expect(badAction.status).toBe(409);
    const badRevision = structuredClone(value);

    badRevision.writes[0].envelope.context.revision = 2;
    const revision = await f.owner.call(path, 'POST', resign(first, badRevision));

    expect(revision.status).toBe(409);
    const written = await f.owner.call(path, 'POST', value);

    expect(written.status).toBe(200);
    const changed = { ...value, writes: [{ ...value.writes[0], expectedRevision: 1 }] };
    const duplicate = await f.owner.call(path, 'POST', resign(first, changed));

    expect(duplicate.status).toBe(409);
    const head = pushHead(written.body);
    const overwrite = push(first, key, { head, epoch: 1, revision: 1, id: value.writes[0].envelope.context.objectId });
    const conflict = await f.owner.call(path, 'POST', overwrite);

    expect(conflict.status).toBe(409);
    const wrongScope = await f.owner.call(`${base(f.tenant)}/domains/${domain}/sync/pull`, 'POST', {
      protocol: 2,
      head: { cursor: 0, checkpoint: null },
    });

    expect(wrongScope.status).toBe(403);
    const ownContext = push(first, key, { head });

    ownContext.writes[0].envelope.context.target = {
      kind: 'resource',
      tenantId: f.target.tenantId,
      groupId: null,
      resourceId: randomUUID(),
    };
    ownContext.writes[0].envelope.context.key.scope = ownContext.writes[0].envelope.context.target;
    const context = await f.owner.call(path, 'POST', resign(first, ownContext));

    expect(context.status).toBe(409);

    await resource.db
      .update(vaultSchema.opaqueStreams)
      .set({ cursor: 2_147_483_647 })
      .where(eq(vaultSchema.opaqueStreams.tenantId, f.target.tenantId));

    const exhausted = await f.owner.call(path, 'POST', push(first, key, { head: { ...head, cursor: 2_147_483_647 } }));

    expect(exhausted.status).toBe(409);
  });

  it('bounds large event pages by bytes and preserves independent scope access', async () => {
    const f = await fixture();
    const first = identity();
    const key = await boot(f, first);
    const firstValue = push(first, key, {
      epoch: 1,
      revision: 1,
      id: randomUUID(),
      kind: 'record',
      generation: 1,
      plaintext: Buffer.alloc(1_048_572, 1),
    });
    const initial = await f.owner.call(`${vaultBase(f.target)}/sync/push`, 'POST', firstValue);

    expect(initial.status).toBe(200);
    const head = pushHead(initial.body);
    const next = await f.owner.call(
      `${vaultBase(f.target)}/sync/push`,
      'POST',
      push(first, key, {
        head,
        epoch: 1,
        revision: 1,
        id: randomUUID(),
        kind: 'snapshot',
        generation: 1,
        plaintext: Buffer.alloc(1_048_572, 2),
      }),
    );

    expect(next.status).toBe(200);
    const read = signedPull(f.owner.browserAuth.csrf, first, key.key, {
      protocol: 2,
      head: { cursor: 0, checkpoint: null },
      limit: 100,
    });
    const page = await f.owner.call(`${vaultBase(f.target)}/sync/pull`, 'POST', read);

    expect(page.body).toMatchObject({ more: true, events: [{ cursor: 1 }] });
  });

  it('enforces configured unit/count/byte quotas before accepting encrypted content', async () => {
    const f = await fixture();
    const policy: ProductPolicy = structuredClone(vaultPolicy(legacyVaultProduct));

    policy.domains[1].quotas = { maxUnitBytes: 4096, maxUnits: 1, maxScopeBytes: 16_384 };
    const access = new Access(resource.db, policy);
    const tenant = await access.createTenant(f.owner.actor);
    const target = await access.createScope(f.owner.actor, tenant, { kind: 'resource' });
    const devices = new KeyDevices(access);
    const sync = new OpaqueSync(access);
    const first = identity();
    const challenge = await devices.request(f.owner.actor, target, domain, { deviceId: first.id, keys: first.keys });
    const key = prove(first, challenge);

    const bootstrap2 = await bootstrapBody(first, key);

    await devices.bootstrap(f.owner.actor, target, domain, bootstrap2);

    const oversized = push(first, key, {
      epoch: 1,
      revision: 1,
      id: randomUUID(),
      kind: 'record',
      generation: 1,
      plaintext: Buffer.alloc(4093),
    });

    await expect(sync.write(f.owner.actor, target, domain, oversized)).rejects.toMatchObject({
      code: 'quota_exceeded',
    });

    const value = push(first, key);
    const receipt = await sync.write(f.owner.actor, target, domain, value);
    const head = pushHead(receipt);

    await expect(sync.write(f.owner.actor, target, domain, push(first, key, { head }))).rejects.toMatchObject({
      code: 'quota_exceeded',
    });

    await resource.db
      .update(vaultSchema.opaqueEvents)
      .set({ bytes: 16_384 })
      .where(
        and(
          eq(vaultSchema.opaqueEvents.tenantId, target.tenantId),
          eq(vaultSchema.opaqueEvents.scopeId, target.scopeId),
        ),
      );

    await expect(
      sync.write(
        f.owner.actor,
        target,
        domain,
        push(first, key, { head, epoch: 1, revision: 2, id: value.writes[0].envelope.context.objectId }),
      ),
    ).rejects.toMatchObject({ code: 'quota_exceeded' });
  });
});
