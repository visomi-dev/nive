import {
  verifyMembershipRecord,
  createOperationId,
  exampleWorkspaceTargetSchema,
  rosterSchema,
  syncReadBody,
} from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { membershipCrypto } from '../../src/db/device-proof';

import { browserSession, enableBackupObjects, fixture, pairingNotice } from './support/persistence';
import {
  authorize,
  boot,
  bootstrapBody,
  deliver,
  identity,
  membershipHead,
  request,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

it.each(['bootstrap', 'join'] as const)('recognizes a runtime vault member after %s', async (mode) => {
  const f = await fixture();
  const workspace = await f.owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(workspace.body);
  const session = await browserSession({ ...f.owner.actor.principal, method: 'local-agent' });
  const agent = {
    ...f.owner,
    call: (path: string, method?: string, body?: unknown) =>
      f.owner.call(path, method, body, { cookie: `visomi.sid=${session.cookie}`, 'x-csrf-token': session.csrf }),
  };
  const device = identity();
  const devices = `${vaultBase(target)}/devices`;

  if (mode === 'bootstrap') {
    // Published runtime 0.3.0 submits two signed records and keeps the encrypted TXT off server.
    const deviceProof = await request(agent, target, device);
    const { primary } = await bootstrapBody(device, deviceProof);
    const recoveryProof = await request(agent, target, identity(device.encryption));
    const genesis = await verifyMembershipRecord(membershipCrypto, primary);
    const recovery = await transition(device, genesis, {
      kind: 'approve',
      memberKind: 'recovery',
      proof: recoveryProof,
      delivery: deliver(recoveryProof),
    });

    await expect(agent.call(`${devices}/bootstrap`, 'POST', { primary, recovery })).resolves.toMatchObject({
      status: 200,
    });
  } else {
    const browser = identity();

    await boot({ ...f, target }, browser);

    const proof = await request(agent, target, device);
    const head = await membershipHead(f.owner, target);
    const approval = await transition(browser, head, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
    });

    await expect(f.owner.call(`${devices}/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });
  }

  pairingNotice.mockClear().mockRejectedValueOnce(new Error('Synthetic unavailable notification transport'));
  const pull = async () => {
    const { key, pin } = await membershipHead(f.owner, target);
    const read = { protocol: 1 as const, head: { cursor: 0, checkpoint: null }, limit: 25 };
    const authorization = authorize(device, key, pin.epoch, 'sync', {
      body: syncReadBody(read, session.csrf),
      operationId: createOperationId(globalThis.crypto),
    });

    return agent.call(`${vaultBase(target)}/sync/pull`, 'POST', { ...read, authorization });
  };

  await expect(pull()).resolves.toMatchObject({ status: 200 });

  await expect(pull()).resolves.toMatchObject({ status: 200 });

  expect(pairingNotice).toHaveBeenCalledExactlyOnceWith(f.owner.actor.principal.id);

  const result = await f.owner.call(devices);
  const roster = rosterSchema.parse(result.body);

  expect(roster.devices.filter(({ localAgent }) => localAgent).map(({ id }) => id)).toEqual([device.id]);
});
