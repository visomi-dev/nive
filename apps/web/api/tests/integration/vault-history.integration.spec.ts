import { expect, it } from 'vitest';
import {
  membershipRecordSchema,
  syncHeadSchema,
  verifyMembershipRecord,
  type DeviceDelivery,
  type MembershipRecord,
} from '@visomi-stack/shared-db';

import { membershipCrypto } from '../../src/db/device-proof';

import { fixture } from './support/persistence';
import { boot, deliver, identity, membershipHead, push, request, transition, vaultBase } from './support/vault';

it('binds historical grants to the current signer, recipient, generation and exact approval body', async () => {
  const f = await fixture();
  const signer = identity();
  const recipient = identity();
  const first = await boot(f, signer);
  const created = await f.owner.call(`${vaultBase(f.target)}/sync/push`, 'POST', push(signer, first));

  expect(created.status).toBe(200);
  const path = `${vaultBase(f.target)}/devices`;
  let head = await membershipHead(f.owner, f.target);
  const commit = async (action: string, record: MembershipRecord) => {
    await expect(f.owner.call(path + action, 'POST', record)).resolves.toMatchObject({ status: 200 });

    const next = await verifyMembershipRecord(membershipCrypto, record, head);

    head = next;
  };
  const rotate = async (deliveries: DeviceDelivery[]) => {
    // These throwaway recipients have distinct signing identities and never open their deliveries.
    const temporary = identity(signer.encryption);
    const proof = await request(f.owner, f.target, temporary);
    const accept = await transition(signer, head, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
      ...(proof.key.generation > 1 ? { history: [deliver(proof, 1)] } : {}),
    });

    await commit('/approve', accept);

    const revoke = await transition(signer, head, {
      kind: 'revoke',
      deviceIds: [temporary.id],
    });

    await commit('/revoke', revoke);

    const rotation = await transition(signer, head, { kind: 'rotate', deliveries });

    await commit('/rotate', rotation);
  };

  await rotate([deliver(first, 2)]);

  for (const variant of ['future', 'duplicate', 'recipient', 'unsigned'] as const) {
    const proof = await request(f.owner, f.target, recipient);
    const delivery = deliver(proof);
    const historical = deliver(proof, 1);
    let history: DeviceDelivery[];

    switch (variant) {
      case 'future':
        history = [delivery];
        break;
      case 'duplicate':
        history = [historical, historical];
        break;
      case 'recipient':
        history = [{ ...historical, binding: { ...historical.binding, ownerId: signer.id } }];
        break;
      case 'unsigned':
        history = [historical];
        break;
    }

    const change = { kind: 'approve' as const, memberKind: 'device' as const, proof, delivery };
    const record = await transition(signer, head, variant === 'unsigned' ? change : { ...change, history });
    const input = { ...record, payload: { ...record.payload, change: { ...change, history } } };
    const result = await f.owner.call(`${path}/approve`, 'POST', input);

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: 'device_proof_invalid' });
  }

  const proof = await request(f.owner, f.target, recipient);
  const body = {
    kind: 'approve' as const,
    memberKind: 'device' as const,
    proof,
    delivery: deliver(proof),
    history: [deliver(proof, 1)],
  };
  const approved = await transition(signer, head, body);

  await commit('/approve', approved);

  const delivery = await f.owner.call(`${path}/${recipient.id}/delivery`);

  expect(delivery.status).toBe(200);
  expect(membershipRecordSchema.parse(delivery.body).payload.change).toEqual(body);

  const second = await f.owner.call(
    `${vaultBase(f.target)}/sync/push`,
    'POST',
    push(signer, first, {
      head: syncHeadSchema.parse(created.body),
      epoch: approved.payload.epoch,
      revision: 1,
      kind: 'record',
      generation: 2,
    }),
  );

  expect(second.status).toBe(200);

  await rotate([deliver(first, 3), deliver(proof, 3)]);

  const candidate = identity(recipient.encryption);

  for (const complete of [false, true]) {
    const candidateProof = await request(f.owner, f.target, candidate);
    const history = complete ? [deliver(candidateProof, 1), deliver(candidateProof, 2)] : [deliver(candidateProof, 1)];
    const transitionBody = await transition(signer, head, {
      kind: 'approve',
      memberKind: 'device',
      proof: candidateProof,
      delivery: deliver(candidateProof),
      history,
    });
    const result = await f.owner.call(`${path}/approve`, 'POST', transitionBody);

    expect(result.status).toBe(complete ? 200 : 409);

    if (!complete) {
      expect(result.body).toEqual({ error: 'device_history_required' });
    }
  }
});
