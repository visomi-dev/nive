import { randomUUID } from 'node:crypto';

import { authSchema, persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  assistantJobKeyKind,
  assistantJobKeyReaderOffer,
  exampleWorkspaceTargetSchema,
  legacyVaultProduct,
  niveVaultProduct,
  serializeDataEnvelope,
  syncCheckpointMessage,
  vaultProductHeader,
  vaultProductProtocol,
  vaultWorkspaceResponseSchema,
  type MembershipPayload,
  type SyncHead,
  type VaultProduct,
} from '@visomi-stack/shared-db';
import { and, eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { Access } from '../../src/access/service';
import { acceptJobKeyReaderReport, allJobKeyReadersSupported } from '../../src/db/job-key-readers';

import {
  backupObjects,
  browserSession,
  client,
  enableBackupObjects,
  fixture,
  policy,
  resource,
} from './support/persistence';
import {
  boot,
  deliver,
  digest,
  domain,
  identity,
  membershipHead,
  push,
  pushHead,
  request,
  signedPull,
  signedState,
  transition,
  vaultBase,
  type Identity,
} from './support/vault';

enableBackupObjects((objects) => objects);

const { keyDevices, keyScopes, opaqueEvents, opaqueStreams, opaqueUnits } = vaultSchema;
const initial = { cursor: 0, checkpoint: null };
const currentOffer = [2, assistantJobKeyReaderOffer];
const upgradeRequired = { status: 409, body: { error: 'job_key_reader_required' } };

async function setup(inline = false, product: VaultProduct = legacyVaultProduct) {
  const f = await fixture();
  const legacy = product === legacyVaultProduct;
  const owner = legacy
    ? f.owner
    : {
        ...f.owner,
        call: (path: string, method?: string, body?: unknown, headers?: Record<string, string>) =>
          f.owner.call(path, method, body, { ...headers, [vaultProductHeader]: vaultProductProtocol }),
      };
  const access = legacy ? new Access(resource.db, policy) : Access.vault(resource.db);
  const workspace = await (legacy
    ? owner.call('/vault/workspaces/setup', 'POST', {}).then(({ body }) => body)
    : access.startVault(owner.actor, {}, product));
  const { product: _product, ...target } = vaultWorkspaceResponseSchema.parse(workspace);

  if (inline) {
    await resource.db
      .update(persistenceSchema.scopes)
      .set({ objectBackup: false })
      .where(eq(persistenceSchema.scopes.id, target.scopeId));
  }

  const path = vaultBase(target);
  const ready = () => access.withScope(owner.actor, target, 'read', allJobKeyReadersSupported);
  const device = identity();
  const proof = await boot({ owner, target }, device);
  const roster = () => membershipHead(owner, target);

  async function approval(
    signer: Identity,
    recipient: Identity,
    memberKind: 'device' | 'recovery',
    headers?: Record<string, string>,
  ) {
    const recipientProof = await request(owner, target, recipient);

    return change(
      signer,
      { kind: 'approve', memberKind, proof: recipientProof, delivery: deliver(recipientProof) },
      headers,
    );
  }

  async function change(signer: Identity, payload: MembershipPayload['change'], headers?: Record<string, string>) {
    const head = await roster();
    const record = await transition(signer, head, payload);

    await expect(owner.call(`${path}/devices/${payload.kind}`, 'POST', record, headers)).resolves.toMatchObject({
      status: 200,
    });
  }

  async function signing(signer: Identity, protocols: number[], head: SyncHead, csrf = owner.browserAuth.csrf) {
    const current = await roster();

    return signedPull(csrf, signer, current.key, { protocols, head, signedState: true }, { epoch: current.pin.epoch });
  }

  function pull(signer = device, protocols = currentOffer, head: SyncHead = initial) {
    return signing(signer, protocols, head).then((body) => owner.call(`${path}/sync/pull`, 'POST', body));
  }

  const reports = (id: string) =>
    resource.db
      .select({ version: keyDevices.jobKeyReaderVersion, xmin: sql<string>`xmin::text` })
      .from(keyDevices)
      .where(and(eq(keyDevices.scopeId, target.scopeId), eq(keyDevices.id, id)));

  return { ...f, owner, target, path, ready, device, proof, roster, approval, change, signing, pull, reports };
}

it('accepts old pulls, rejects edited offers, and stores only changed reports for the verified identity', async () => {
  const f = await setup();
  const old = await f.signing(f.device, [2], initial);

  await expect(f.owner.call(`${f.path}/sync/pull`, 'POST', old)).resolves.toMatchObject({ status: 200 });

  await expect(f.ready()).resolves.toBe(false);

  const supported = await f.signing(f.device, currentOffer, initial);
  const invalid = { status: 400, body: { error: 'device_proof_invalid' } };

  await expect(f.owner.call(`${f.path}/sync/pull`, 'POST', { ...old, protocols: currentOffer })).resolves.toMatchObject(
    invalid,
  );

  await expect(f.owner.call(`${f.path}/sync/pull`, 'POST', { ...supported, protocols: [2] })).resolves.toMatchObject(
    invalid,
  );

  await expect(f.reports(f.device.id)).resolves.toMatchObject([{ version: null }]);

  const reports = await Promise.all([f.pull(), f.pull()]);

  for (const result of reports) {
    expect(result).toMatchObject({ status: 200, body: { protocol: 2 } });
  }

  await expect(f.ready()).resolves.toBe(true);

  const previous = await f.reports(f.device.id);

  expect(previous).toMatchObject([{ version: 1 }]);

  await expect(f.pull()).resolves.toMatchObject({ status: 200 });

  await expect(f.reports(f.device.id)).resolves.toEqual(previous);

  await expect(f.pull(f.device, [2, 1002])).resolves.toMatchObject({ status: 200 });

  await expect(f.ready()).resolves.toBe(false);

  await expect(f.reports(f.device.id)).resolves.toMatchObject([{ version: null }]);

  await expect(f.pull()).resolves.toMatchObject({ status: 200 });

  await expect(f.pull(f.device, [2], { cursor: 1, checkpoint: 'A'.repeat(43) })).resolves.toMatchObject({
    status: 409,
    body: { error: 'sync_rollback_detected' },
  });

  await expect(f.ready()).resolves.toBe(false);

  await expect(f.pull()).resolves.toMatchObject({ status: 200 });

  await expect(f.pull(f.device, [2])).resolves.toMatchObject({ status: 200 });

  await expect(f.ready()).resolves.toBe(false);
});

it('requires reports from newly linked runtimes and replacement devices, and skips recovery and revoked identities', async () => {
  const f = await setup();
  const recovery = identity();
  const agent = identity();
  const replacement = identity();

  await expect(f.pull()).resolves.toMatchObject({ status: 200 });

  await f.approval(f.device, recovery, 'recovery');

  await expect(f.ready()).resolves.toBe(true);

  await expect(f.reports(recovery.id)).resolves.toMatchObject([{ version: null }]);

  await f.approval(f.device, agent, 'device');

  await expect(f.ready()).resolves.toBe(false);

  const session = await browserSession({ ...f.owner.actor.principal, method: 'local-agent' });
  const authorization = { cookie: `visomi.sid=${session.cookie}`, 'x-csrf-token': session.csrf };
  const report = await f.signing(agent, currentOffer, initial, session.csrf);

  await expect(f.owner.call(`${f.path}/sync/pull`, 'POST', report, authorization)).resolves.toMatchObject({
    status: 200,
  });

  await expect(f.ready()).resolves.toBe(true);

  const verified = await browserSession({ ...f.owner.actor.principal, secondFactor: 'email' });

  await f.approval(recovery, replacement, 'device', {
    cookie: `visomi.sid=${verified.cookie}`,
    'x-csrf-token': verified.csrf,
  });

  await expect(f.ready()).resolves.toBe(false);

  await expect(f.pull(replacement)).resolves.toMatchObject({ status: 200 });

  await expect(f.ready()).resolves.toBe(true);

  const downgrade = await f.signing(agent, [2], initial, session.csrf);

  await expect(f.owner.call(`${f.path}/sync/pull`, 'POST', downgrade, authorization)).resolves.toMatchObject({
    status: 200,
  });

  await expect(f.ready()).resolves.toBe(false);

  const refreshed = await f.signing(agent, currentOffer, initial, session.csrf);

  await expect(f.owner.call(`${f.path}/sync/pull`, 'POST', refreshed, authorization)).resolves.toMatchObject({
    status: 200,
  });

  await expect(f.reports(agent.id)).resolves.toMatchObject([{ version: 1 }]);

  await f.change(f.device, { kind: 'revoke', deviceIds: [agent.id] });

  await expect(f.ready()).resolves.toBe(true);

  await expect(f.pull(agent)).resolves.toMatchObject({ status: 403 });

  await expect(f.reports(agent.id)).resolves.toMatchObject([{ version: null }]);
});

it('keeps independent reports for the same credentials in different Personal vaults', async () => {
  const f = await setup();
  const workspace = await f.owner.call('/vault/workspaces/setup', 'POST', { additional: true });
  const target = exampleWorkspaceTargetSchema.parse(workspace.body);
  const proof = await boot({ ...f, target }, f.device);
  const access = new Access(resource.db, policy);
  const secondReady = () => access.withScope(f.owner.actor, target, 'read', allJobKeyReadersSupported);

  await expect(f.pull()).resolves.toMatchObject({ status: 200 });

  await expect(f.ready()).resolves.toBe(true);

  await expect(secondReady()).resolves.toBe(false);

  const report = signedPull(f.owner.browserAuth.csrf, f.device, proof.key, { protocols: currentOffer, head: initial });

  await expect(f.owner.call(`${vaultBase(target)}/sync/pull`, 'POST', report)).resolves.toMatchObject({ status: 200 });

  await expect(f.pull(f.device, [2])).resolves.toMatchObject({ status: 200 });

  await expect(f.ready()).resolves.toBe(false);

  await expect(secondReady()).resolves.toBe(true);
});

it('fails closed for a non-Personal or uninitialized roster and an active device without its enrollment row', async () => {
  const f = await fixture();
  const access = new Access(resource.db, policy);

  await resource.db
    .update(persistenceSchema.tenants)
    .set({ vaultKind: 'family' })
    .where(eq(persistenceSchema.tenants.id, f.target.tenantId));

  await expect(access.withScope(f.owner.actor, f.target, 'read', allJobKeyReadersSupported)).resolves.toBe(false);

  const owner = await client();
  const workspace = await owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(workspace.body);
  const ready = () => access.withScope(owner.actor, target, 'read', allJobKeyReadersSupported);

  await expect(ready()).resolves.toBe(false);

  const registry = eq(keyScopes.scopeId, target.scopeId);

  await resource.db.insert(keyScopes).values({ ...target, domain });

  await expect(ready()).resolves.toBe(false);

  await resource.db.delete(keyScopes).where(registry);

  const device = identity();
  const proof = await boot({ ...f, owner, target }, device);
  const [entry] = await resource.db.select().from(keyScopes).where(registry);

  await expect(
    access.withScope(owner.actor, target, 'read', (context) =>
      acceptJobKeyReaderReport(context, { ...proof.key, domain: 'other-private' }, device.id, {
        current: null,
        offered: 1,
      }),
    ),
  ).resolves.toBe(false);

  await resource.db.update(keyScopes).set({ membershipHead: null }).where(registry);

  await expect(ready()).resolves.toBe(false);

  await resource.db.update(keyScopes).set({ membershipHead: entry.membershipHead, epoch: 2 }).where(registry);

  await expect(ready()).resolves.toBe(false);

  await resource.db.update(keyScopes).set({ epoch: 1 }).where(registry);

  const predicate = eq(keyDevices.id, device.id);

  await resource.db.update(keyDevices).set({ removalRequested: true, jobKeyReaderVersion: 1 }).where(predicate);

  await expect(ready()).resolves.toBe(false);

  await resource.db.update(keyDevices).set({ removalRequested: false, revokedAt: new Date() }).where(predicate);

  await expect(ready()).resolves.toBe(false);

  await resource.db.update(keyDevices).set({ revokedAt: null, jobKeyReaderVersion: 0 }).where(predicate);

  await expect(ready()).resolves.toBe(false);

  const body = signedPull(owner.browserAuth.csrf, device, proof.key, { protocols: currentOffer, head: initial });

  await expect(owner.call(`${vaultBase(target)}/sync/pull`, 'POST', body)).resolves.toMatchObject({ status: 200 });

  await expect(ready()).resolves.toBe(true);

  await resource.db.delete(keyDevices).where(predicate);

  await expect(ready()).resolves.toBe(false);
});

it.each([
  ['inline', legacyVaultProduct],
  ['object-backed', legacyVaultProduct],
  ['object-backed', niveVaultProduct],
] as const)(
  'requires a fresh report against live and retained job keys on the %s %s stream',
  async (storage, product) => {
    const inline = storage === 'inline';
    const f = await setup(inline, product);

    expect(f.proof.key.product).toBe(product);
    const ordinary = push(f.device, f.proof, { id: '88888888-8888-8888-8888-888888888888' });
    const saved = await f.owner.call(`${f.path}/sync/push`, 'POST', ordinary);
    const first = pushHead(saved.body);

    expect(saved.status).toBe(200);

    await expect(f.pull(f.device, [2], first)).resolves.toMatchObject({ status: 200 });

    const id = '33333333-3333-8333-8333-333333333333';
    const job = push(f.device, f.proof, { id, kind: assistantJobKeyKind, head: first });
    const [{ envelope }] = job.writes;
    const wire = serializeDataEnvelope(envelope);
    const blob = randomUUID();
    const target = { ...f.target, domain };
    const reference = {
      format: 'vault-object' as const,
      version: 1 as const,
      id: blob,
      digest: digest(wire),
      generation: 1,
    };
    const head = { cursor: 2, checkpoint: digest(syncCheckpointMessage(2, first.checkpoint, envelope)) };
    const bytes = Buffer.byteLength(wire);

    await expect(f.owner.call(`${f.path}/sync/push`, 'POST', job)).resolves.toMatchObject({ status: 400 });

    if (!inline) {
      await backupObjects!.put(`vault-backups/${f.target.scopeId}/${blob}`, wire);
    }

    // Model restored data without introducing a writer or bypassing the public push refusal.
    await resource.db.transaction(async (tx) => {
      const stored = { ...target, ...head, bytes, envelope: inline ? envelope : reference };

      await tx.insert(opaqueUnits).values({ ...stored, id, generation: 1, revision: 1 });

      await tx.insert(opaqueEvents).values({ ...stored, previousCheckpoint: first.checkpoint });

      await tx.update(opaqueStreams).set(head).where(eq(opaqueStreams.scopeId, f.target.scopeId));
    });

    await expect(f.pull()).resolves.toMatchObject({
      status: 200,
      body: { head, events: [expect.anything(), { ...head, envelope }] },
    });

    await expect(f.pull(f.device, [2], head)).resolves.toMatchObject(upgradeRequired);

    await expect(f.ready()).resolves.toBe(false);

    await expect(f.pull(f.device, [2], first)).resolves.toMatchObject(upgradeRequired);

    const roster = await f.roster();
    const snapshot = await signedState(f.device, roster, head, [ordinary.writes[0].envelope, envelope]);

    await expect(f.owner.call(`${f.path}/sync/checkpoint`, 'POST', snapshot)).resolves.toMatchObject({ status: 200 });

    const tombstone = push(f.device, f.proof, { id, kind: 'tombstone', revision: 2, head });
    const deleted = await f.owner.call(`${f.path}/sync/push`, 'POST', tombstone);

    expect(deleted.status).toBe(200);

    await expect(f.pull(f.device, [2], first)).resolves.toMatchObject(upgradeRequired);

    await expect(f.pull(f.device, [2], pushHead(deleted.body))).resolves.toMatchObject({ status: 200 });

    await resource.db
      .update(opaqueStreams)
      .set({ floorCursor: head.cursor, floorCheckpoint: head.checkpoint })
      .where(eq(opaqueStreams.scopeId, f.target.scopeId));

    await expect(f.pull(f.device, [2])).resolves.toMatchObject(upgradeRequired);

    await expect(f.pull()).resolves.toMatchObject({
      status: 200,
      body: { floor: head, units: expect.arrayContaining([expect.objectContaining({ envelope })]) },
    });
  },
);

it.each(['device', 'vault', 'account'] as const)('removes the stored report when deleting its %s', async (kind) => {
  const f = await setup();

  await expect(f.pull()).resolves.toMatchObject({ status: 200 });

  await expect(f.reports(f.device.id)).resolves.toMatchObject([{ version: 1 }]);

  if (kind === 'device') {
    await resource.db.delete(keyDevices).where(eq(keyDevices.id, f.device.id));
  } else if (kind === 'vault') {
    await resource.db.delete(persistenceSchema.scopes).where(eq(persistenceSchema.scopes.id, f.target.scopeId));
  } else {
    await resource.db.delete(authSchema.users).where(eq(authSchema.users.id, f.owner.actor.principal.id));
  }

  await expect(f.reports(f.device.id)).resolves.toEqual([]);
});
