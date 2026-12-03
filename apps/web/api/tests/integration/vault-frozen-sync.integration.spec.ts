import { createOperationId, exampleWorkspaceTargetSchema, syncReadBody, syncWatchBody } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { createVaultWatch } from '../../src/db/vault-watch';

import { base, enableBackupObjects, fixture, grant, resource } from './support/persistence';
import {
  authorize,
  boot,
  deliver,
  identity,
  membershipHead,
  push,
  request,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

it('denies pull, watch, push and delivery to a frozen device that still has read and write access', async () => {
  const f = await fixture();
  const created = await f.owner.call(`${base(f.tenant)}/children`, 'POST', { kind: 'resource', objectBackup: true });

  expect(created.status).toBe(200);
  const scoped = { ...f, target: exampleWorkspaceTargetSchema.parse(created.body) };
  const ownerDevice = identity();
  const memberDevice = identity(ownerDevice.encryption);

  await boot(scoped, ownerDevice);

  await grant(scoped, 'manager');

  const devicesPath = `${vaultBase(scoped.target)}/devices`;
  const proof = await request(f.member, scoped.target, memberDevice);
  const initial = await membershipHead(f.owner, scoped.target);
  const approval = await transition(ownerDevice, initial, {
    kind: 'approve',
    proof,
    memberKind: 'device',
    delivery: deliver(proof),
  });

  await expect(f.owner.call(`${devicesPath}/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

  const syncPath = `${vaultBase(scoped.target)}/sync`;
  const epoch = approval.payload.epoch;
  const read = { protocol: 1 as const, head: { cursor: 0, checkpoint: null }, limit: 25 };
  const session = { id: f.member.actor.sessionId, user: f.member.actor.principal, csrf: f.member.browserAuth.csrf };
  const signSync = (body: unknown) =>
    authorize(memberDevice, proof.key, epoch, 'sync', { body, operationId: createOperationId(globalThis.crypto) });
  const pull = () =>
    f.member.call(`${syncPath}/pull`, 'POST', { ...read, authorization: signSync(syncReadBody(read, session.csrf)) });
  const watch = () => createVaultWatch(resource.db)(session, signSync(syncWatchBody(session.csrf)));
  const delivery = () => f.member.call(`${devicesPath}/${memberDevice.id}/delivery`);
  const write = () => f.member.call(`${syncPath}/push`, 'POST', push(memberDevice, proof, { head: read.head, epoch }));

  await expect(write()).resolves.toMatchObject({ status: 200 });

  await expect(pull()).resolves.toMatchObject({ status: 200, body: { events: [expect.any(Object)] } });

  await expect(watch()).resolves.toBe(scoped.target.scopeId);

  await expect(delivery()).resolves.toMatchObject({ status: 200 });

  await grant(scoped, 'editor');

  const denied = { status: 403, body: { error: 'device_approval_required' } };

  await expect(pull()).resolves.toMatchObject(denied);

  await expect(watch()).rejects.toMatchObject({ status: 403, code: 'device_approval_required' });

  await expect(write()).resolves.toMatchObject(denied);

  await expect(delivery()).resolves.toMatchObject({ status: 404, body: { error: 'device_delivery_unavailable' } });

  await expect(f.owner.call(devicesPath)).resolves.toMatchObject({
    status: 200,
    body: {
      epoch,
      phase: 'rotating',
      devices: expect.arrayContaining([
        expect.objectContaining({ id: memberDevice.id, removalRequested: true, revokedAt: null }),
      ]),
    },
  });
});
