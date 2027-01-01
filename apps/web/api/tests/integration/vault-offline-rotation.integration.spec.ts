import { randomUUID } from 'node:crypto';

import { vaultSchema } from '@visomi-stack/backend-db';
import { exampleWorkspaceTargetSchema, retentionDayMs } from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { enableBackupObjects, fixture, resource } from './support/persistence';
import { browserServer, type FixtureHost, type ProtocolBrowser } from './support/browser-server';
import { connectBrowserReplica, initializeBrowserVault, installBrowserDelivery } from './support/browser-vault';
import {
  pushHead,
  boot,
  deliver,
  digest,
  identity,
  membershipHead,
  push,
  request,
  signedState,
  transition,
  vaultBase,
} from './support/vault';

enableBackupObjects((objects) => objects);

it('keeps an offline survivor write through rotation until an explicit rebase commits', async () => {
  const f = await fixture();
  const signer = identity();
  const first = await boot(f, signer);
  const path = vaultBase(f.target);
  const objectId = randomUUID();
  const seed = await f.owner.call(`${path}/sync/push`, 'POST', push(signer, first, { id: objectId }));

  expect(seed.status).toBe(200);
  const firstHead = pushHead(seed.body);
  const temporary = await request(f.owner, f.target, identity());
  const approve = async (proof: typeof first) => {
    const previous = await membershipHead(f.owner, f.target);
    const approval = await transition(signer, previous, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
    });

    await expect(f.owner.call(`${path}/devices/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

    return { previous: previous.pin, pin: { epoch: approval.payload.epoch, checkpoint: approval.next } };
  };

  await approve(temporary);

  const server = await browserServer();

  try {
    const member = await server.client(f.owner.browserAuth.cookie);
    const { proof } = await initializeBrowserVault(member, {
      key: first.key,
      ownerId: first.ownerId,
      csrf: f.owner.browserAuth.csrf,
      path: `/api${path}`,
      bootstrap: false,
      usePin: false,
    });
    const approval = await approve(proof);
    const signerPin = { deviceId: first.deviceId, signing: first.keys.signing, membership: approval.previous };
    const epoch = await installBrowserDelivery(member, digest(JSON.stringify([first.ownerId, signerPin])));
    const pull = () => member.page.evaluate(() => (globalThis as FixtureHost).client.replica!.pull());
    const flush = () => member.page.evaluate(() => (globalThis as FixtureHost).client.replica!.flush());
    const state = () =>
      member.page.evaluate(async (object) => {
        const {
          client,
          modules: { api },
        } = globalThis as FixtureHost;
        const id = api.replicaId(client.binding.ownerId, client.binding.key, client.binding.key.scope);

        const pin = await client.storage.pin(id);
        const pending = await client.storage.pending(id);
        const unit = await client.storage.unit(id, object);

        return { pin, pending, unit };
      }, objectId);

    expect(epoch).toBe(approval.pin.epoch);

    await connectBrowserReplica(member, epoch);

    await pull();

    await member.context.setOffline(true);

    const pending = await stageBrowserWrite(member, objectId, 'Synthetic survivor offline edit');

    await expect(flush()).rejects.toThrow('Failed to fetch');

    const offline = await state();

    expect(offline.pin).toEqual({ ...firstHead, generation: 1, epoch });
    expect(offline.pending).toEqual(pending);
    expect(pending).toMatchObject({
      head: firstHead,
      writes: [{ envelope: { context: { key: { generation: 1 }, revision: 2 } } }],
    });

    const beforeRevocation = await membershipHead(f.owner, f.target);
    const revoke = await transition(signer, beforeRevocation, {
      kind: 'revoke',
      deviceIds: [temporary.deviceId],
    });

    await expect(f.owner.call(`${path}/devices/revoke`, 'POST', revoke)).resolves.toMatchObject({ status: 200 });

    const generationKey = Buffer.alloc(32, 23);
    const beforeRotation = await membershipHead(f.owner, f.target);
    const rotation = await transition(signer, beforeRotation, {
      kind: 'rotate',
      deliveries: [deliver(first, 2, generationKey), deliver(proof, 2, generationKey)],
    });

    await expect(f.owner.call(`${path}/devices/rotate`, 'POST', rotation)).resolves.toMatchObject({ status: 200 });

    const remote = await f.owner.call(
      `${path}/sync/push`,
      'POST',
      push(signer, first, {
        head: firstHead,
        epoch: rotation.payload.epoch,
        revision: 2,
        id: objectId,
        generation: 2,
        rawDataKey: generationKey,
        plaintext: Buffer.from('Synthetic concurrent generation two edit'),
      }),
    );

    expect(remote.status).toBe(200);
    const remoteHead = pushHead(remote.body);

    await member.context.setOffline(false);

    await expect(flush()).rejects.toThrow('synthetic_sync_rejected 409 device_state_conflict');

    const afterRejection = await state();

    expect(afterRejection).toEqual(offline);

    const current = await member.page.evaluate(async (pin) => {
      const {
        client,
        modules: { api, contracts },
      } = globalThis as FixtureHost;
      const response = await fetch(`${client.path}/devices`);
      const roster = await response.json();
      const log = contracts.membershipLogSchema.parse(roster.membership);
      const { generation } = contracts.keyDomainSchema.parse(roster.key);
      const verified = await contracts.verifyMembershipLog(
        api.membershipCrypto(crypto),
        log,
        pin,
        client.binding.ownerId,
        { ...client.binding.key, generation },
      );
      const change = log.records.at(-1)?.payload.change;
      const grant =
        change?.kind === 'rotate' &&
        change.deliveries.find(({ binding }) => binding.deviceId === client.binding.deviceId);

      if (!verified.members.has(client.binding.deviceId) || !grant) {
        throw new Error('synthetic_surviving_device_required');
      }

      const binding = { ...client.binding, key: verified.key };
      const raw = await client.custody.openMembership(grant.binding, grant);

      try {
        await client.vault.advanceGeneration(binding, raw, true);
      } finally {
        raw.fill(0);
      }

      client.binding = binding;

      return verified.pin.epoch;
    }, approval.pin);

    expect(current).toBe(rotation.payload.epoch);

    await connectBrowserReplica(member, current);

    await pull();

    const synchronized = await state();

    expect(synchronized.pin).toEqual({ ...remoteHead, generation: 2, epoch: current });
    expect(synchronized.pending).toEqual(pending);
    expect(synchronized.unit?.context).toMatchObject({ key: { generation: 2 }, revision: 2 });

    const replacement = await stageBrowserWrite(member, objectId);

    expect(replacement.operationId).not.toBe(pending.operationId);
    expect(replacement.writes[0].envelope.nonce).not.toBe(pending.writes[0].envelope.nonce);
    expect(replacement).toMatchObject({
      head: remoteHead,
      authorization: { epoch: current, key: { generation: 2 } },
      writes: [
        {
          expectedRevision: 2,
          envelope: {
            context: { objectId, key: { generation: 2 }, revision: 3, previousCheckpoint: remoteHead.checkpoint },
          },
        },
      ],
    });
    const rebased = await state();

    expect(rebased.pending).toEqual(replacement);

    await flush();

    const after = await state();

    expect(after.pin).toMatchObject({ cursor: remoteHead.cursor + 1, generation: 2, epoch: current });
    expect(after.pending).toBeUndefined();
    expect(after.unit).toEqual(replacement.writes[0].envelope);

    const cleartext = await member.page.evaluate(async (envelope) => {
      const { client } = globalThis as FixtureHost;
      const clear = await client.vault.decrypt(envelope.context, envelope);

      try {
        return new TextDecoder().decode(clear);
      } finally {
        clear.fill(0);
      }
    }, replacement.writes[0].envelope);

    expect(cleartext).toBe('Synthetic survivor offline edit');
  } finally {
    await server.close();
  }
}, 120_000);

it('recovers a 31-day offline device from compacted object history and preserves its outbox', async () => {
  const { owner } = await fixture();
  const created = await owner.call('/vault/workspaces/setup', 'POST', {});
  const target = exampleWorkspaceTargetSchema.parse(created.body);
  const path = vaultBase(target);
  const signer = identity();
  const first = await boot({ owner, target }, signer);
  const server = await browserServer();

  try {
    const browser = await server.client(owner.browserAuth.cookie);
    const { proof } = await initializeBrowserVault(browser, {
      key: first.key,
      ownerId: first.ownerId,
      csrf: owner.browserAuth.csrf,
      path: `/api${path}`,
      bootstrap: false,
      usePin: false,
    });
    const previous = await membershipHead(owner, target);
    const approval = await transition(signer, previous, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof),
    });

    await expect(owner.call(`${path}/devices/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

    const signerPin = { deviceId: signer.id, signing: first.keys.signing, membership: previous.pin };
    const epoch = await installBrowserDelivery(browser, digest(JSON.stringify([first.ownerId, signerPin])));
    const membership = await membershipHead(owner, target);
    const objectId = randomUUID();
    const publish = async (write: ReturnType<typeof push>) => {
      const response = await owner.call(`${path}/sync/push`, 'POST', write);

      expect(response.status).toBe(200);
      const head = pushHead(response.body);
      const snapshot = await signedState(signer, membership, head, [write.writes[0].envelope]);

      await expect(owner.call(`${path}/sync/checkpoint`, 'POST', snapshot)).resolves.toMatchObject({ status: 200 });

      return head;
    };
    const before = await publish(push(signer, first, { id: objectId, epoch }));
    const pull = () => browser.page.evaluate(() => (globalThis as FixtureHost).client.replica!.pull());
    const flush = () => browser.page.evaluate(() => (globalThis as FixtureHost).client.replica!.flush());
    const state = () =>
      browser.page.evaluate(async (selectedId) => {
        const {
          client,
          modules: { api },
        } = globalThis as FixtureHost;
        const id = api.replicaId(client.binding.ownerId, client.binding.key, client.binding.key.scope);
        const pending = await client.storage.pending(id);
        const pin = await client.storage.pin(id);
        const needsReview = await (pending && client.storage.requiresRebase(id, pending.operationId));
        const unit = await client.storage.unit(id, selectedId);

        return { pin, pending, needsReview, unit };
      }, objectId);

    await connectBrowserReplica(browser, epoch, { epoch, checkpoint: approval.next });

    await pull();

    await browser.context.setOffline(true);

    const aged = new Date(Date.now() - 31 * retentionDayMs);

    await browser.page.clock.setFixedTime(aged);

    const pending = await stageBrowserWrite(browser, objectId, 'Synthetic unsent offline edit');

    await expect(flush()).rejects.toThrow('Failed to fetch');

    await expect(state()).resolves.toMatchObject({ pin: before, pending });

    const remote = push(signer, first, { head: before, id: objectId, revision: 2, epoch });
    const head = await publish(remote);
    const { opaqueEvents } = vaultSchema;

    await resource.db.update(opaqueEvents).set({ createdAt: aged }).where(eq(opaqueEvents.scopeId, target.scopeId));

    await expect(owner.call(`${path}/maintenance`, 'POST', { limit: 100 })).resolves.toMatchObject({
      status: 200,
      body: { events: 2, publishedObjects: 1 },
    });

    await browser.page.clock.setFixedTime(new Date());

    await browser.context.setOffline(false);

    await expect(owner.call(`${path}/sync/push`, 'POST', pending)).resolves.toMatchObject({
      status: 409,
      body: { error: 'operation_expired' },
    });

    await pull();

    const recovered = await state();

    expect(recovered).toEqual({
      pin: { ...head, epoch, generation: 1 },
      pending,
      needsReview: true,
      unit: remote.writes[0].envelope,
    });

    await expect(flush()).rejects.toMatchObject({ message: expect.stringContaining('revision-conflict') });

    await expect(state()).resolves.toEqual(recovered);

    const replacement = await stageBrowserWrite(browser, objectId);

    expect(replacement.operationId).not.toBe(pending.operationId);

    await flush();

    await flush();

    await expect(state()).resolves.toMatchObject({
      pin: { cursor: head.cursor + 1 },
      unit: replacement.writes[0].envelope,
      pending: undefined,
    });

    const events = await resource.db
      .select({ cursor: opaqueEvents.cursor })
      .from(opaqueEvents)
      .where(eq(opaqueEvents.scopeId, target.scopeId));

    expect(events).toEqual([{ cursor: head.cursor + 1 }]);
  } finally {
    await server.close();
  }
}, 120_000);

function stageBrowserWrite(member: ProtocolBrowser, objectId: string, text?: string) {
  return member.page.evaluate(
    async ({ objectId: targetObjectId, text: content }) => {
      const {
        client,
        modules: { api, contracts },
      } = globalThis as FixtureHost;
      const replica = client.replica!;
      const id = api.replicaId(client.binding.ownerId, client.binding.key, client.binding.key.scope);
      const pin = await client.storage.pin(id);
      const unit = await client.storage.unit(id, targetObjectId);
      const pending = await client.storage.pending(id);

      if (pending && pending.writes.length > 1) {
        throw new Error('Expected a one-object outbox');
      }

      if (
        content === undefined ? pending?.writes[0]?.envelope.context.objectId !== targetObjectId : pending !== undefined
      ) {
        throw new Error('synthetic_pending_write_mismatch');
      }

      let clear: Uint8Array;

      if (pending) {
        const decrypted = await client.vault.decrypt(pending.writes[0].envelope.context, pending.writes[0].envelope);

        clear = decrypted;
      } else {
        clear = new TextEncoder().encode(content);
      }

      const revision = (unit?.context.revision ?? 0) + 1;
      const head = { cursor: pin.cursor, checkpoint: pin.checkpoint };

      try {
        const envelope = await client.vault.encrypt(
          {
            key: client.binding.key,
            target: client.binding.key.scope,
            objectId: targetObjectId,
            schemaVersion: 1,
            revision,
            kind: 'record',
            previousCheckpoint: pin.checkpoint,
          },
          clear,
        );
        const operationId = contracts.createOperationId(crypto);
        const body = {
          protocol: 2 as const,
          operationId,
          writes: [{ expectedRevision: revision - 1, envelope }],
          head,
        };
        const bodyHash = await api.webCryptoDigest(crypto)(JSON.stringify(contracts.syncBatchBody(body)));
        const authorization = await client.custody.sign({
          key: client.binding.key,
          target: envelope.context.target,
          deviceId: client.binding.deviceId,
          operationId,
          epoch: pin.epoch,
          action: 'sync',
          bodyHash,
        });
        const value = contracts.syncBatchSchema.parse({ ...body, authorization });

        if (pending) {
          await replica.resolve(pending.operationId, value);
        } else {
          await replica.enqueue(value);
        }

        return value;
      } finally {
        clear.fill(0);
      }
    },
    { objectId, text },
  );
}
