import { vaultSchema } from '@visomi-stack/backend-db';
import {
  retentionDayMs,
  verifyMembershipLog,
  verifyMembershipRecord,
  verifySyncRecovery,
  type SyncHead,
} from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { it, expect } from 'vitest';

import { Access } from '../../src/access/service';
import { membershipCrypto } from '../../src/db/device-proof';
import { KeyDevices } from '../../src/db/devices';
import { OpaqueSync } from '../../src/db/opaque';
import { PersistenceMaintenance } from '../../src/db/maintenance';

import { browserSession, fixture, policy, resource } from './support/persistence';
import {
  pushHead,
  bootstrapBody,
  deliver,
  domain,
  identity,
  prove,
  push,
  signedPull,
  signedState,
  transition,
} from './support/vault';

it('authenticates the last signed state after recovery-key enrollment and rotation following device loss', async () => {
  const { owner } = await fixture();
  const { actor } = owner;
  const confirmed = await browserSession({ ...actor.principal, authenticatedAt: Date.now(), secondFactor: 'email' });

  await expect(owner.call('/vault/recovery-authentication')).resolves.toMatchObject({
    status: 401,
    body: { error: 'reauthentication_required' },
  });

  await expect(
    owner.call('/vault/recovery-authentication', 'GET', undefined, {
      cookie: `visomi.sid=${confirmed.cookie}`,
    }),
  ).resolves.toMatchObject({ status: 200, body: { confirmed: true } });

  const configured = structuredClone(policy);

  Object.assign(configured.domains[1], { recovery: 'user-held-recovery-key' });

  const access = new Access(resource.db, configured);
  const tenant = await access.createTenant(actor);
  const target = await access.createScope(actor, tenant, { kind: 'resource' });
  const devices = new KeyDevices(access);
  const sync = new OpaqueSync(access);
  const lost = identity();
  const recovery = identity(lost.encryption);
  const replacement = identity();
  const challenge = async (device: typeof lost) => {
    const raw = await devices.request(actor, target, domain, { deviceId: device.id, keys: device.keys });

    return prove(device, raw);
  };
  const lostProof = await challenge(lost);
  const recoveryProof = await challenge(recovery);
  const { primary } = await bootstrapBody(lost, lostProof);
  const genesis = await verifyMembershipRecord(membershipCrypto, primary);
  const recoveryRecord = await transition(lost, genesis, {
    kind: 'approve',
    memberKind: 'recovery',
    proof: recoveryProof,
    delivery: deliver(recoveryProof),
  });

  await devices.bootstrap(actor, target, domain, { primary, recovery: recoveryRecord });

  const roster = () => devices.roster(actor, target, domain);
  const anchor = { epoch: 2, checkpoint: recoveryRecord.next };
  const verified = async () => {
    const { membership, key } = await roster();
    const head = await verifyMembershipLog(membershipCrypto, membership, anchor, lostProof.ownerId, key);

    return { head, records: membership.records };
  };
  const write = push(lost, lostProof, { epoch: 2 });
  const receipt = await sync.write(actor, target, domain, write);
  const head = pushHead(receipt);
  const beforeCompaction = await verified();
  const certificate = await signedState(lost, beforeCompaction.head, head, [write.writes[0].envelope]);
  const recoveryCertificate = await signedState(recovery, beforeCompaction.head, head, [write.writes[0].envelope]);

  await expect(sync.checkpoints.publish(actor, target, domain, recoveryCertificate)).rejects.toMatchObject({
    code: 'device_proof_invalid',
  });

  await sync.checkpoints.publish(actor, target, domain, certificate);

  await resource.db
    .update(vaultSchema.opaqueEvents)
    .set({ createdAt: new Date(Date.now() - 31 * retentionDayMs) })
    .where(eq(vaultSchema.opaqueEvents.scopeId, target.scopeId));

  const maintenance = new PersistenceMaintenance(access);
  const compacted = await maintenance.run(actor, target, domain, { limit: 1 });

  expect(compacted).toMatchObject({ events: 1 });

  const replacementProof = await challenge(replacement);
  const beforeApproval = await verified();
  const approved = await transition(recovery, beforeApproval.head, {
    kind: 'approve',
    memberKind: 'device',
    proof: replacementProof,
    delivery: deliver(replacementProof),
  });

  const unconfirmed = await challenge(identity());
  const refused = await transition(recovery, beforeApproval.head, {
    kind: 'approve',
    memberKind: 'device',
    proof: unconfirmed,
    delivery: deliver(unconfirmed),
  });

  await expect(devices.approve(actor, target, domain, refused)).rejects.toMatchObject({
    code: 'reauthentication_required',
  });

  await devices.approve(
    { ...actor, principal: { ...actor.principal, authenticatedAt: Date.now(), secondFactor: 'email' } },
    target,
    domain,
    approved,
  );

  const beforeRevoke = await verified();
  const revoke = await transition(replacement, beforeRevoke.head, { kind: 'revoke', deviceIds: [lost.id] });

  await devices.changeMembership(actor, target, domain, revoke, 'revoke');

  const beforeRotate = await verified();
  const duringRotation = await signedState(replacement, beforeRotate.head, head, [write.writes[0].envelope]);

  await expect(sync.checkpoints.publish(actor, target, domain, duringRotation)).rejects.toMatchObject({
    code: 'sync_checkpoint_conflict',
  });

  const rotate = await transition(replacement, beforeRotate.head, {
    kind: 'rotate',
    deliveries: [deliver(recoveryProof, 2), deliver(replacementProof, 2)],
  });

  await devices.changeMembership(actor, target, domain, rotate, 'rotate');

  const rotated = await roster();

  expect(rotated).toMatchObject({ key: { generation: 2 }, history: [1] });

  const membership = await verified();
  const { key, pin } = membership.head;
  const ordinary = identity(lost.encryption);
  const ordinaryProof = await challenge(ordinary);
  const missingHistory = await transition(replacement, membership.head, {
    kind: 'approve',
    memberKind: 'device',
    proof: ordinaryProof,
    delivery: deliver(ordinaryProof),
  });

  await expect(devices.approve(actor, target, domain, missingHistory)).rejects.toMatchObject({
    code: 'device_history_required',
  });

  const csrf = 'synthetic-csrf';
  const pull = (requested: SyncHead) =>
    sync.read(
      actor,
      target,
      domain,
      signedPull(csrf, replacement, key, { protocol: 2, head: requested, signedState: true }, { epoch: pin.epoch }),
      csrf,
    );
  const initialHead = { cursor: 0, checkpoint: null };
  const initial = { ...initialHead, generation: key.generation, epoch: pin.epoch };
  const checkpoint = await pull(initialHead);
  const options = {
    membership,
    key,
    target: key.scope,
    crypto: membershipCrypto,
    pin: initial,
    authenticate: async () => undefined,
  };

  await expect(verifySyncRecovery(checkpoint, options)).rejects.toMatchObject({ code: 'context-mismatch' });

  await expect(verifySyncRecovery(checkpoint, { ...options, recoveryDeviceId: replacement.id })).resolves.toMatchObject(
    {
      proof: certificate,
      units: [{ envelope: write.writes[0].envelope }],
    },
  );

  const continued = await pull(head);

  expect(continued).toMatchObject({ generation: 2, head, events: [], more: false });
});
