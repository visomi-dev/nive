import { readFile } from 'node:fs/promises';

import { vaultSchema } from '@visomi-stack/backend-db';
import {
  exampleVaultWorkspacePageSchema,
  exampleWorkspaceTargetSchema,
  syncHeadSchema,
  verifyMembershipRecord,
} from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { Access } from '../../src/access/service';
import { membershipCrypto } from '../../src/db/device-proof';
import { KeyDevices } from '../../src/db/devices';
import { OpaqueSync } from '../../src/db/opaque';

import {
  backupObjects,
  base,
  client,
  fixture,
  grant,
  policy,
  resource,
  enableBackupObjects,
  pairingNotice,
  vaultNotice,
} from './support/persistence';
import {
  boot,
  bootstrapBody,
  deliver,
  domain,
  identity,
  membershipHead,
  prove,
  request,
  push,
  signedPull,
  transition,
  vaultBase,
} from './support/vault';

let fault: 'readback' | 'delete' | 'retained-delete' | 'foreign-list' | undefined;

enableBackupObjects((objects) => ({
  ...objects,
  async get(key, bytes) {
    const body = await objects.get(key, bytes);

    return fault === 'readback' ? body.slice(1) : body;
  },
  async delete(key) {
    if (fault === 'delete') {
      throw new Error();
    }

    if (fault !== 'retained-delete') {
      await objects.delete(key);
    }
  },
  async *list(prefix) {
    if (fault === 'foreign-list') {
      yield `vault-backups/${crypto.randomUUID()}/${crypto.randomUUID()}`;

      return;
    }

    yield* objects.list(prefix);
  },
}));
it('commits both enrolled identities together and rejects mismatched recovery approval', async () => {
  const f = await fixture();
  const created = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const primaryDevice = identity();
  const recoveryDevice = identity();
  const make = async (scope: typeof target) => {
    const first = await request(f.owner, scope, primaryDevice);
    const proof = await request(f.owner, scope, recoveryDevice);
    const { primary } = await bootstrapBody(primaryDevice, first);
    const head = await verifyMembershipRecord(membershipCrypto, primary);
    const change = { kind: 'approve' as const, memberKind: 'recovery' as const, proof, delivery: deliver(proof) };

    const record = await transition(primaryDevice, head, change);

    return { primary, recovery: record, change };
  };
  const submit = (scope: typeof target, body: unknown) =>
    f.owner.call(`${vaultBase(scope)}/devices/bootstrap`, 'POST', body);
  const input = await make(target);

  await expect(submit(target, { primary: input.recovery })).resolves.toMatchObject({
    status: 400,
    body: { error: 'device_proof_invalid' },
  });

  for (const payload of [
    {
      ...input.recovery.payload,
      change: { ...input.change, proof: { ...input.change.proof, ownerId: f.outsider.actor.principal.id } },
    },
    { ...input.recovery.payload, signer: recoveryDevice.id },
  ]) {
    await expect(
      submit(target, { primary: input.primary, recovery: { ...input.recovery, payload } }),
    ).resolves.toMatchObject({ status: 400 });
  }
  const invalid = { ...input.recovery, payload: { ...input.recovery.payload, epoch: 3 } };

  await expect(submit(target, { primary: input.primary, recovery: invalid })).resolves.toMatchObject({ status: 409 });

  await expect(f.owner.call(`${vaultBase(target)}/devices`)).resolves.toMatchObject({
    status: 409,
    body: { error: 'key_scope_uninitialized' },
  });

  const inline = await make(f.target);

  await expect(submit(f.target, { primary: inline.primary, recovery: inline.recovery })).resolves.toMatchObject({
    status: 403,
  });

  const valid = await make(target);

  await expect(submit(target, { primary: valid.primary, recovery: valid.recovery })).resolves.toMatchObject({
    status: 200,
    body: { epoch: 2 },
  });

  await expect(f.owner.call(`${vaultBase(target)}/devices/${recoveryDevice.id}/delivery`)).resolves.toMatchObject({
    status: 200,
    body: { next: valid.recovery.next },
  });
});

it('requires a manifest grant for recovery and migrates existing personal and household vaults', async () => {
  const owner = await client();
  const oldPolicy = structuredClone(policy);
  const privateDomain = oldPolicy.domains[1];

  if (privateDomain.readers !== 'client-keys-only') {
    throw new Error('synthetic_fixture_invalid');
  }

  delete privateDomain.objectBackedRecovery;
  const access = new Access(resource.db, oldPolicy);
  const oldPersonal = await access.startVault(owner.actor, {});
  const oldFamily = await access.startVault(owner.actor, { kind: 'family' });
  const target = exampleWorkspaceTargetSchema.parse(oldPersonal);
  const family = exampleWorkspaceTargetSchema.parse(oldFamily);
  const devices = new KeyDevices(access);
  const primaryDevice = identity();
  const recoveryDevice = identity(primaryDevice.encryption);
  const challenge = async (device: typeof primaryDevice) => {
    const requested = await devices.request(owner.actor, target, domain, { deviceId: device.id, keys: device.keys });

    return prove(device, requested);
  };
  const primaryProof = await challenge(primaryDevice);
  const { primary } = await bootstrapBody(primaryDevice, primaryProof);
  const proof = await challenge(recoveryDevice);
  const head = await verifyMembershipRecord(membershipCrypto, primary);
  const recovery = await transition(primaryDevice, head, {
    kind: 'approve',
    memberKind: 'recovery',
    proof,
    delivery: deliver(proof),
  });

  await expect(devices.bootstrap(owner.actor, target, domain, { primary, recovery })).rejects.toMatchObject({
    status: 403,
    code: 'scope_access_denied',
  });

  const retryProof = await challenge(primaryDevice);
  const retry = await bootstrapBody(primaryDevice, retryProof);

  await devices.bootstrap(owner.actor, target, domain, { primary: retry.primary });

  const legacySync = new OpaqueSync(access, backupObjects);
  const entry = push(primaryDevice, retryProof);
  const stored = await legacySync.write(owner.actor, target, domain, entry);

  await expect(owner.call(`${vaultBase(target)}/devices`)).resolves.toMatchObject({
    status: 409,
    body: { error: 'policy_migration_required' },
  });

  const migration = new URL(
    '../../../../../libs/backend/db/src/lib/migrations/20261215062824_vault-recovery-policy/migration.sql',
    import.meta.url,
  );
  const sql = await readFile(migration, 'utf8');

  await resource.pool.query(sql);

  await expect(owner.call(`${vaultBase(target)}/devices`)).resolves.toMatchObject({ status: 200 });

  const read = signedPull(owner.browserAuth.csrf, primaryDevice, retryProof.key);

  await expect(owner.call(`${vaultBase(target)}/sync/pull`, 'POST', read)).resolves.toMatchObject({
    status: 200,
    body: { head: syncHeadSchema.parse(stored), events: [{ envelope: entry.envelope }] },
  });

  await expect(owner.call('/vault/workspaces')).resolves.toMatchObject({
    status: 200,
    body: { items: [target] },
  });

  await expect(owner.call('/vault/workspaces/setup', 'POST', { kind: 'family' })).resolves.toMatchObject({
    status: 200,
    body: family,
  });
});

it('invalidates backed Vault watchers after approval, revocation, and rotation', async () => {
  const f = await fixture();
  const setup = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(setup.body);
  const primary = identity();
  const first = await boot({ ...f, target }, primary);
  const peer = await request(f.owner, target, identity(primary.encryption));
  const path = `${vaultBase(target)}/devices`;
  const initial = await membershipHead(f.owner, target);
  const approved = await transition(primary, initial, {
    kind: 'approve',
    memberKind: 'device',
    proof: peer,
    delivery: deliver(peer),
  });

  vaultNotice.mockRejectedValueOnce(new Error('Synthetic unavailable notification transport'));

  await expect(f.owner.call(`${path}/approve`, 'POST', approved)).resolves.toMatchObject({ status: 200 });

  expect(vaultNotice).toHaveBeenCalledExactlyOnceWith(target.scopeId, 'private-resources', 0);
  expect(pairingNotice).toHaveBeenCalledExactlyOnceWith(peer.ownerId);
  const afterApproval = await membershipHead(f.owner, target);
  const revoked = await transition(primary, afterApproval, {
    kind: 'revoke',
    deviceIds: [peer.deviceId],
  });

  await expect(f.owner.call(`${path}/revoke`, 'POST', revoked)).resolves.toMatchObject({ status: 200 });

  expect(vaultNotice).toHaveBeenCalledTimes(2);
  expect(vaultNotice).toHaveBeenLastCalledWith(target.scopeId, 'private-resources', 0);
  expect(pairingNotice).toHaveBeenCalledOnce();
  const afterRevocation = await membershipHead(f.owner, target);
  const rotated = await transition(primary, afterRevocation, {
    kind: 'rotate',
    deliveries: [deliver(first, 2)],
  });

  await expect(f.owner.call(`${path}/rotate`, 'POST', rotated)).resolves.toMatchObject({ status: 200 });

  expect(vaultNotice).toHaveBeenCalledTimes(3);
  expect(vaultNotice).toHaveBeenLastCalledWith(target.scopeId, 'private-resources', 0);
  expect(pairingNotice).toHaveBeenCalledTimes(2);
  expect(pairingNotice).toHaveBeenLastCalledWith(first.ownerId);
});

it('requires owner confirmation and resumes deletion after a staged object or interrupted storage cleanup', async () => {
  const f = await fixture();
  const create = async () => {
    const response = await f.owner.call('/vault/workspaces/setup', 'POST', { additional: true });

    return exampleWorkspaceTargetSchema.parse(response.body);
  };
  const target = await create();
  const device = identity();
  const primary = await boot({ ...f, target }, device);
  const other = await create();

  await boot({ ...f, target: other }, identity());

  const endpoint = `/vault/workspaces/${target.tenantId}/${target.scopeId}`;
  const removal = (scopeId = target.scopeId) => f.owner.call(endpoint, 'DELETE', { confirmScopeId: scopeId });

  await expect(removal(other.scopeId)).resolves.toMatchObject({ status: 403 });

  await expect(f.outsider.call(endpoint, 'DELETE', { confirmScopeId: target.scopeId })).resolves.toMatchObject({
    status: 403,
  });

  await expect(
    f.owner.call(`${base({ tenantId: target.tenantId, scopeId: target.tenantId })}/members`, 'PUT', {
      userId: f.member.actor.principal.id,
      active: true,
    }),
  ).resolves.toMatchObject({ status: 200 });

  await grant(f, 'manager', target);

  await expect(f.member.call(endpoint, 'DELETE', { confirmScopeId: target.scopeId })).resolves.toMatchObject({
    status: 403,
  });

  await expect(
    f.owner.call(`/vault/workspaces/${f.tenant.tenantId}/${f.tenant.scopeId}`, 'DELETE', {
      confirmScopeId: f.tenant.scopeId,
    }),
  ).resolves.toMatchObject({ status: 403 });

  await expect(
    f.owner.call(`/vault/workspaces/${f.target.tenantId}/${f.target.scopeId}`, 'DELETE', {
      confirmScopeId: f.target.scopeId,
    }),
  ).resolves.toMatchObject({ status: 403 });

  expect(vaultNotice).not.toHaveBeenCalled();
  const write = push(device, primary);
  const stored = await f.owner.call(`${vaultBase(target)}/sync/push`, 'POST', write);

  expect(stored.status).toBe(200);

  try {
    fault = 'readback';

    await expect(
      f.owner.call(
        `${vaultBase(target)}/sync/push`,
        'POST',
        push(device, primary, {
          head: syncHeadSchema.parse(stored.body),
          epoch: 1,
          revision: 2,
          id: write.envelope.context.objectId,
        }),
      ),
    ).resolves.toMatchObject({ status: 503 });

    await expect(removal()).resolves.toMatchObject({ status: 409 });

    await resource.db
      .update(vaultSchema.backupStaging)
      .set({ expiresAt: new Date(0) })
      .where(eq(vaultSchema.backupStaging.scopeId, target.scopeId));

    fault = 'foreign-list';

    await expect(removal()).resolves.toMatchObject({ status: 503 });

    fault = 'retained-delete';

    await expect(removal()).resolves.toMatchObject({ status: 503 });

    fault = 'delete';
    vaultNotice.mockClear().mockRejectedValueOnce(new Error('Synthetic unavailable notification transport'));

    await expect(removal()).resolves.toMatchObject({ status: 503 });

    expect(vaultNotice).toHaveBeenCalledExactlyOnceWith(target.scopeId, 'private-resources', 0);

    await expect(f.owner.call(`${vaultBase(target)}/devices`)).resolves.toMatchObject({ status: 409 });

    const directory = '/vault/workspaces';
    const cachedClient = exampleVaultWorkspacePageSchema.shape.items.element.omit({ deletingBackup: true }).array();
    const legacy = await f.owner.call(directory);

    expect(cachedClient.parse(legacy.body.items).map((item) => item.scopeId)).toEqual([other.scopeId]);
    const current = await f.owner.call(`${directory}?includeDeleting=true`);

    expect(current.body.items).toHaveLength(2);
    expect(current.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scopeId: target.scopeId, deletingBackup: true }),
        expect.objectContaining({ scopeId: other.scopeId, deletingBackup: false }),
      ]),
    );
    const firstPage = await f.owner.call(`${directory}?includeDeleting=true&limit=1`);

    expect(firstPage.body.items).toEqual(current.body.items.slice(0, 1));
    expect(firstPage.body.next).toBe(firstPage.body.items[0].scopeId);
    const lastPage = await f.owner.call(`${directory}?includeDeleting=true&limit=1&after=${firstPage.body.next}`);

    expect(lastPage.body.items).toEqual(current.body.items.slice(1));
    expect(lastPage.body.next).toBeNull();
  } finally {
    fault = undefined;
  }

  await expect(removal()).resolves.toMatchObject({ status: 200 });

  expect(vaultNotice).toHaveBeenCalledTimes(2);
  expect(vaultNotice).toHaveBeenLastCalledWith(target.scopeId, 'private-resources', 0);

  await expect(f.owner.call(`${vaultBase(target)}/devices`)).resolves.toMatchObject({ status: 403 });

  await expect(f.owner.call(`${vaultBase(other)}/devices`)).resolves.toMatchObject({ status: 200 });

  await expect(
    f.owner.call(`/vault/workspaces/${other.tenantId}/${other.scopeId}`, 'DELETE', {
      confirmScopeId: other.scopeId,
    }),
  ).resolves.toMatchObject({ status: 200 });
});
