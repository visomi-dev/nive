import { randomBytes, randomUUID } from 'node:crypto';

import { householdLedgerObjectId } from '@nive/household/access';
import { authSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  deviceHistoryLimit,
  exampleWorkspaceTargetSchema,
  syncHeadSchema,
  verifyMembershipRecord,
  type DeviceDelivery,
  type MembershipRecord,
} from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';

import { membershipCrypto } from '../../src/db/device-proof';

import { denied, household, invite, inviteEmail, label, unavailable } from './support/household';
import { enableBackupObjects, resource } from './support/persistence';
import { deliver, digest, identity, membershipHead, push, request, transition, vaultBase } from './support/vault';

enableBackupObjects((objects) => objects);

const pin = { cursor: 0, checkpoint: null } as const;
const capped = { status: 409, body: { error: 'household_history_limit' } };

it('rejects invitations and approvals beyond the existing signed history limit', async () => {
  const room = await household();
  const { owner, target, path, access, signer, first } = room;
  let dataHead = syncHeadSchema.parse(pin);
  let head = await membershipHead(owner, target);
  const retained = deviceHistoryLimit + 1;
  const keys = Array.from({ length: retained + 1 }, () => randomBytes(32));
  const commit = async (record: MembershipRecord) => {
    await expect(owner.call(`${path}/devices/${record.payload.change.kind}`, 'POST', record)).resolves.toMatchObject({
      status: 200,
    });

    const next = await verifyMembershipRecord(membershipCrypto, record, head);

    head = next;
  };

  let beforeLimit: Awaited<ReturnType<typeof invite>> | undefined;
  let lastApproval: MembershipRecord | undefined;

  for (const [index, rawDataKey] of keys.entries()) {
    const generation = index + 1;

    if (index % 8 === 0) {
      await resource.db.delete(authSchema.rateLimits);
    }

    const written = await owner.call(
      `${path}/sync/push`,
      'POST',
      push(signer, first, {
        generation,
        id: householdLedgerObjectId,
        epoch: head.pin.epoch,
        revision: generation,
        head: dataHead,
        rawDataKey,
      }),
    );

    expect(written.status).toBe(200);
    dataHead = syncHeadSchema.parse(written.body);

    if (generation > retained) {
      break;
    }

    if (generation === retained) {
      const permitted = await invite(room);

      beforeLimit = permitted;
    }

    const temporary = identity(signer.encryption);
    const proof = await request(owner, target, temporary);
    const history: DeviceDelivery[] = keys.slice(0, index).map((raw, slot) => deliver(proof, slot + 1, raw));

    const approved = await transition(signer, head, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof, generation, rawDataKey),
      ...(history.length ? { history } : {}),
    });

    lastApproval = approved;

    await commit(approved);

    const revoked = await transition(signer, head, { kind: 'revoke', deviceIds: [temporary.id] });

    await commit(revoked);

    const rotation = await transition(signer, head, {
      kind: 'rotate',
      deliveries: [deliver(first, generation + 1, keys[generation])],
    });

    await commit(rotation);
  }

  await expect(owner.call(`${access}/invites`, 'POST', { email: inviteEmail, label })).resolves.toMatchObject(capped);

  await expect(owner.call(`${beforeLimit!.path}/approve`, 'POST', lastApproval)).resolves.toMatchObject(capped);
}, 60_000);

it('rejects sharing of legacy scopes with another object and bounds pending invitations', async () => {
  const room = await household();
  const { access, owner, target } = room;
  const personal = await owner.call('/vault/workspaces/setup', 'POST', {});
  const personalTarget = exampleWorkspaceTargetSchema.parse(personal.body);

  await expect(owner.call(`${vaultBase(personalTarget)}/devices/household`)).resolves.toMatchObject(denied);

  const outsideHousehold = `${vaultBase(personalTarget)}/devices/household/invites/${randomUUID()}/enrollment`;

  await expect(
    owner.call(outsideHousehold, 'POST', { secret: digest('synthetic non-household token'), step: 'preview' }),
  ).resolves.toMatchObject(unavailable);

  await resource.db.insert(vaultSchema.householdInvites).values(
    Array.from({ length: 32 }, () => ({
      ...target,
      id: randomUUID(),
      digest: digest(randomUUID()),
      email: inviteEmail,
      label,
      expiresAt: new Date(Date.now() + 60_000),
    })),
  );

  await expect(owner.call(`${access}/invites`, 'POST', { email: inviteEmail, label })).resolves.toMatchObject({
    status: 429,
    body: { error: 'household_invite_quota' },
  });

  // Slice 1's generic scope accepted other object IDs. Even a tombstone keeps that identity in history.
  await resource.db.insert(vaultSchema.opaqueUnits).values({
    ...target,
    domain: 'private-resources',
    id: randomUUID(),
    revision: 1,
    generation: 1,
    cursor: 1,
    checkpoint: digest('synthetic legacy object'),
    bytes: 0,
    tombstone: true,
  });

  await expect(owner.call(`${access}/invites`, 'POST', { email: inviteEmail, label })).resolves.toMatchObject({
    status: 409,
    body: { error: 'household_history_unshareable' },
  });
});
