import { exampleWorkspaceTargetSchema, syncWatchBody } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { createVaultWatch } from '../../src/db/vault-watch';

import { base, enableBackupObjects, fixture, grant, resource, vaultNotice } from './support/persistence';
import {
  authorize,
  boot,
  deliver,
  identity,
  membershipHead,
  push,
  request,
  signedPull,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

it.each([false, true])(
  'denies frozen and revoked devices across Vault operations (object backup: %s)',
  async (objectBackup) => {
    const f = await fixture();
    const created = await f.owner.call(`${base(f.tenant)}/children`, 'POST', {
      kind: 'resource',
      ...(objectBackup ? { objectBackup } : {}),
    });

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
    let { key, epoch } = approval.payload;
    const read = { protocol: 1 as const, head: { cursor: 0, checkpoint: null }, limit: 25 };
    const session = { id: f.member.actor.sessionId, user: f.member.actor.principal, csrf: f.member.browserAuth.csrf };
    const pull = () =>
      f.member.call(`${syncPath}/pull`, 'POST', signedPull(session.csrf, memberDevice, key, read, { epoch }));
    const verifyWatch = createVaultWatch(resource.db);
    const watch = () =>
      verifyWatch(session, authorize(memberDevice, key, epoch, 'sync', { body: syncWatchBody(session.csrf) }));
    const delivery = () => f.member.call(`${devicesPath}/${memberDevice.id}/delivery`);
    const writeBody = () => push(memberDevice, { ...proof, key }, { head: read.head, epoch });
    const write = () => f.member.call(`${syncPath}/push`, 'POST', writeBody());

    const denied = { status: 403, body: { error: 'device_approval_required' } };
    const deniedWatch = { status: 403, code: 'device_approval_required' };
    const deniedDelivery = { status: 404, body: { error: 'device_delivery_unavailable' } };

    await expect(f.member.call(`${syncPath}/pull`, 'POST', read)).resolves.toMatchObject(denied);

    await expect(
      f.member.call(`${syncPath}/push`, 'POST', { ...writeBody(), authorization: undefined }),
    ).resolves.toMatchObject(denied);

    await expect(verifyWatch(session, undefined)).rejects.toMatchObject(deniedWatch);

    await expect(write()).resolves.toMatchObject({ status: 200 });

    await expect(pull()).resolves.toMatchObject({ status: 200, body: { events: [expect.any(Object)] } });

    await expect(watch()).resolves.toEqual({
      scopeId: scoped.target.scopeId,
      keyScopeId: scoped.target.scopeId,
      domain: key.domain,
    });

    expect(vaultNotice).toHaveBeenCalledWith(scoped.target.scopeId, key.domain, 1);

    await expect(delivery()).resolves.toMatchObject({ status: 200 });

    await grant(scoped, 'editor');

    await expect(pull()).resolves.toMatchObject(denied);

    await expect(watch()).rejects.toMatchObject(deniedWatch);

    await expect(write()).resolves.toMatchObject(denied);

    await expect(delivery()).resolves.toMatchObject(deniedDelivery);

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

    const frozen = await membershipHead(f.owner, scoped.target);
    const revoke = await transition(ownerDevice, frozen, { kind: 'revoke', deviceIds: [memberDevice.id] });

    await expect(f.owner.call(`${devicesPath}/revoke`, 'POST', revoke)).resolves.toMatchObject({ status: 200 });

    const revoked = await membershipHead(f.owner, scoped.target);

    ({ key, epoch } = { key: revoked.key, epoch: revoked.pin.epoch });

    await expect(pull()).resolves.toMatchObject(denied);

    await expect(watch()).rejects.toMatchObject(deniedWatch);

    await expect(write()).resolves.toMatchObject(denied);

    await expect(delivery()).resolves.toMatchObject(deniedDelivery);
  },
);
