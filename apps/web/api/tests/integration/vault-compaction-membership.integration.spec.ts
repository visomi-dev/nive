import { vaultSchema } from '@visomi-stack/backend-db';
import {
  exampleWorkspaceTargetSchema,
  retentionDayMs,
  syncPageSchema,
  syncRecoverySchema,
  type SyncHead,
} from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { enableBackupObjects, fixture, resource } from './support/persistence';
import {
  boot,
  deliver,
  identity,
  membershipHead,
  push,
  pushHead,
  request,
  signedPull,
  signedState,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

it.each(['checkpoint signer', 'different device'] as const)(
  'refuses a compacted snapshot after removing the %s or moving it to an earlier generation',
  async (removed) => {
    const { owner } = await fixture();
    const created = await owner.call('/vault/workspaces/setup', 'POST', {});
    const target = exampleWorkspaceTargetSchema.parse(created.body);
    const path = vaultBase(target);
    const signer = identity();
    const first = await boot({ owner, target }, signer);
    const reader = identity();
    const third = identity();
    const approve = async (device: typeof reader) => {
      const proof = await request(owner, target, device);
      const previous = await membershipHead(owner, target);
      const signed = await transition(signer, previous, {
        kind: 'approve',
        memberKind: 'device',
        proof,
        delivery: deliver(proof),
      });

      await expect(owner.call(`${path}/devices/approve`, 'POST', signed)).resolves.toMatchObject({ status: 200 });

      return proof;
    };
    const readerProof = await approve(reader);
    const thirdProof = await approve(third);
    const enrolled = await membershipHead(owner, target);
    const publish = async (write: ReturnType<typeof push>) => {
      const result = await owner.call(`${path}/sync/push`, 'POST', write);

      expect(result.status).toBe(200);

      return pushHead(result.body);
    };
    const seed = push(signer, first, { epoch: enrolled.pin.epoch });
    const readerPin = await publish(seed);
    const id = seed.writes[0].envelope.context.objectId;
    const update = push(signer, first, { head: readerPin, id, revision: 2, epoch: enrolled.pin.epoch });
    const head = await publish(update);
    const checkpoint = await signedState(signer, enrolled, head, [update.writes[0].envelope]);
    const pull = async (from: SyncHead) => {
      const { key, pin } = await membershipHead(owner, target);

      return owner.call(
        `${path}/sync/pull`,
        'POST',
        signedPull(
          owner.browserAuth.csrf,
          reader,
          key,
          { protocol: 2, head: from, signedState: true },
          { epoch: pin.epoch },
        ),
      );
    };

    await expect(owner.call(`${path}/sync/checkpoint`, 'POST', checkpoint)).resolves.toMatchObject({ status: 200 });

    const { opaqueEvents } = vaultSchema;
    const scope = eq(opaqueEvents.scopeId, target.scopeId);

    await resource.db
      .update(opaqueEvents)
      .set({ createdAt: new Date(Date.now() - 31 * retentionDayMs) })
      .where(scope);

    await expect(owner.call(`${path}/maintenance`, 'POST', { limit: 100 })).resolves.toMatchObject({
      status: 200,
      body: { events: 2, publishedObjects: 1 },
    });

    await expect(resource.db.select({ cursor: opaqueEvents.cursor }).from(opaqueEvents).where(scope)).resolves.toEqual(
      [],
    );

    const before = await pull(readerPin);

    expect(before.status).toBe(200);
    expect(syncRecoverySchema.parse(before.body)).toMatchObject({ floor: head, proof: checkpoint });

    const revokedId = removed === 'checkpoint signer' ? signer.id : third.id;
    const revoke = await transition(reader, enrolled, { kind: 'revoke', deviceIds: [revokedId] });

    await expect(owner.call(`${path}/devices/revoke`, 'POST', revoke)).resolves.toMatchObject({ status: 200 });

    const expired = { status: 409, body: { error: 'sync_history_expired' } };
    const afterRevoke = await pull(readerPin);

    if (removed === 'checkpoint signer') {
      expect(afterRevoke).toMatchObject(expired);
    } else {
      expect(afterRevoke.status).toBe(200);
      expect(syncRecoverySchema.parse(afterRevoke.body).proof).toEqual(checkpoint);
    }

    const afterRevocation = await membershipHead(owner, target);
    const survivors = [first, readerProof, thirdProof].filter(({ deviceId }) => deviceId !== revokedId);
    const rotation = await transition(reader, afterRevocation, {
      kind: 'rotate',
      deliveries: survivors.map((proof) => deliver(proof, 2, Buffer.alloc(32, 23))),
    });

    await expect(owner.call(`${path}/devices/rotate`, 'POST', rotation)).resolves.toMatchObject({
      status: 200,
      body: { generation: 2, phase: 'ready' },
    });

    await expect(pull(readerPin)).resolves.toMatchObject(expired);

    const caughtUp = await pull(head);

    expect(caughtUp.status).toBe(200);
    expect(syncPageSchema.parse(caughtUp.body).events).toEqual([]);
  },
  30_000,
);
