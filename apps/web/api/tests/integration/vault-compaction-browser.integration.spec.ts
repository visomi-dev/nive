import { vaultSchema } from '@visomi-stack/backend-db';
import { exampleWorkspaceTargetSchema, retentionDayMs, type MembershipPin } from '@visomi-stack/shared-db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { startVaultHistoryCleanup, type HistoryCleanupReport } from '../../src/db/vault-history-cleanup';

import { stageBrowserWrite } from './support/browser-outbox';
import { browserServer, type FixtureHost, type ProtocolBrowser } from './support/browser-server';
import { connectBrowserReplica, initializeBrowserVault, installBrowserDelivery } from './support/browser-vault';
import { deferred } from './support/history-cleanup';
import { backupObjects, enableBackupObjects, fixture, resource } from './support/persistence';
import {
  boot,
  deliver,
  digest,
  identity,
  membershipHead,
  push,
  pushHead,
  request,
  signedState,
  transition,
  vaultBase,
} from './support/vault';

const { opaqueEvents, opaqueStreams } = vaultSchema;

enableBackupObjects((objects) => objects);

const pull = (browser: ProtocolBrowser) =>
  browser.page.evaluate(() => (globalThis as FixtureHost).client.replica!.pull());
const flush = (browser: ProtocolBrowser) =>
  browser.page.evaluate(() => (globalThis as FixtureHost).client.replica!.flush());

function state(browser: ProtocolBrowser, objectId: string) {
  return browser.page.evaluate(async (selectedId) => {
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
}

async function advance(browser: ProtocolBrowser, previous: MembershipPin) {
  const next = await browser.page.evaluate(async (pin) => {
    const {
      client,
      modules: { api, contracts },
    } = globalThis as FixtureHost;
    const response = await fetch(`${client.path}/devices`);
    const raw: unknown = await response.json();
    const { key, membership } = contracts.rosterSchema.parse(raw);
    const verified = await contracts.verifyMembershipLog(
      api.membershipCrypto(crypto),
      membership,
      pin,
      client.binding.ownerId,
      key,
    );
    const change = membership.records.at(-1)?.payload.change;
    const delivery =
      change?.kind === 'rotate' &&
      change.deliveries.find(({ binding }) => binding.deviceId === client.binding.deviceId);

    if (!delivery) {
      throw new Error('synthetic_rotation_delivery_required');
    }

    const binding = { ...client.binding, key };
    const rawKey = await client.custody.openMembership(delivery.binding, delivery);

    try {
      await client.vault.advanceGeneration(binding, rawKey, true);
    } finally {
      rawKey.fill(0);
    }

    client.binding = binding;

    return verified.pin;
  }, previous);

  await connectBrowserReplica(browser, next.epoch, next);
}

it.each(['none', 'checkpoint signer', 'different device'] as const)(
  'recovers the 31-day outbox after compacting and removing %s',
  async (removed) => {
    const { owner } = await fixture();
    const created = await owner.call('/vault/workspaces/setup', 'POST', {});
    const target = exampleWorkspaceTargetSchema.parse(created.body);
    const path = vaultBase(target);
    const signer = identity();
    const first = await boot({ owner, target }, signer);
    const server = await browserServer();

    try {
      const approve = async (proof: typeof first) => {
        const previous = await membershipHead(owner, target);
        const approval = await transition(signer, previous, {
          kind: 'approve',
          memberKind: 'device',
          proof,
          delivery: deliver(proof),
        });

        await expect(owner.call(`${path}/devices/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

        return previous.pin;
      };
      const enroll = async () => {
        const browser = await server.client(owner.browserAuth.cookie);
        const { proof } = await initializeBrowserVault(browser, {
          key: first.key,
          ownerId: first.ownerId,
          csrf: owner.browserAuth.csrf,
          path: `/api${path}`,
          bootstrap: false,
          usePin: false,
        });
        const membership = await approve(proof);
        const signerPin = { deviceId: signer.id, signing: first.keys.signing, membership };

        await installBrowserDelivery(browser, digest(JSON.stringify([first.ownerId, signerPin])));

        return { browser, proof };
      };
      const actor = identity();
      const actorProof = await request(owner, target, actor);

      await approve(actorProof);

      const otherProof = await request(owner, target, identity());

      await approve(otherProof);

      const returning = await enroll();
      const survivor = await enroll();
      const membership = await membershipHead(owner, target);
      const { epoch } = membership.pin;
      const publish = async (write: ReturnType<typeof push>) => {
        const response = await owner.call(`${path}/sync/push`, 'POST', write);

        expect(response.status).toBe(200);
        const head = pushHead(response.body);
        const certificate = await signedState(signer, membership, head, [write.writes[0].envelope]);

        await expect(owner.call(`${path}/sync/checkpoint`, 'POST', certificate)).resolves.toMatchObject({
          status: 200,
        });

        return head;
      };
      const seed = push(signer, first, { epoch });
      const objectId = seed.writes[0].envelope.context.objectId;
      const before = await publish(seed);

      await connectBrowserReplica(returning.browser, epoch, membership.pin);

      await connectBrowserReplica(survivor.browser, epoch, membership.pin);

      await pull(returning.browser);

      await returning.browser.context.setOffline(true);

      const aged = new Date(Date.now() - 31 * retentionDayMs);

      await returning.browser.page.clock.setFixedTime(aged);

      const pending = await stageBrowserWrite(returning.browser, objectId, 'Synthetic unsent offline edit');

      await expect(flush(returning.browser)).rejects.toThrow('Failed to fetch');

      const offline = await state(returning.browser, objectId);

      expect(offline).toMatchObject({ pin: before, pending });

      const remote = push(signer, first, { head: before, id: objectId, revision: 2, epoch });
      const head = await publish(remote);
      const scope = eq(opaqueEvents.scopeId, target.scopeId);

      await pull(survivor.browser);

      await expect(state(survivor.browser, objectId)).resolves.toMatchObject({ pin: head });

      await resource.db.update(opaqueEvents).set({ createdAt: aged }).where(scope);

      const compacted = deferred<HistoryCleanupReport>();
      const runner = startVaultHistoryCleanup(true, resource, backupObjects, compacted.resolve, 20)!;

      try {
        await expect(compacted.promise).resolves.toMatchObject({ events: 2, objects: 1, failures: 0 });
      } finally {
        await runner.stop();
      }

      await returning.browser.page.clock.setFixedTime(new Date());

      await returning.browser.context.setOffline(false);

      let current = membership;

      if (removed === 'none') {
        await expect(owner.call(`${path}/sync/push`, 'POST', pending)).resolves.toMatchObject({
          status: 409,
          body: { error: 'operation_expired' },
        });
      } else {
        // The acting enrolled device has never pulled. A signed roster does not establish a replica pin.
        const revokedId = removed === 'checkpoint signer' ? first.deviceId : otherProof.deviceId;
        const revoke = await transition(actor, membership, { kind: 'revoke', deviceIds: [revokedId] });

        await expect(owner.call(`${path}/devices/revoke`, 'POST', revoke)).resolves.toMatchObject({ status: 200 });

        const revoked = await membershipHead(owner, target);

        await connectBrowserReplica(survivor.browser, revoked.pin.epoch, revoked.pin);

        const rotating = await pull(survivor.browser);

        expect(rotating.phase).toBe('rotating');
        expect(rotating.checkpointRequested).toBeUndefined();

        if (removed === 'checkpoint signer') {
          await connectBrowserReplica(returning.browser, revoked.pin.epoch, revoked.pin);

          await expect(pull(returning.browser)).rejects.toThrow('sync_history_expired');

          await expect(state(returning.browser, objectId)).resolves.toEqual(offline);
        }

        const surviving = [first, otherProof, actorProof, returning.proof, survivor.proof].filter(
          ({ deviceId }) => deviceId !== revokedId,
        );
        const rotate = await transition(actor, revoked, {
          kind: 'rotate',
          deliveries: surviving.map((proof) => deliver(proof, 2, Buffer.alloc(32, 23))),
        });

        await expect(owner.call(`${path}/devices/rotate`, 'POST', rotate)).resolves.toMatchObject({ status: 200 });

        const rotated = await membershipHead(owner, target);

        current = rotated;

        await advance(returning.browser, membership.pin);

        await advance(survivor.browser, membership.pin);

        await expect(pull(returning.browser)).rejects.toThrow('sync_history_expired');

        await expect(state(returning.browser, objectId)).resolves.toEqual(offline);

        await expect(pull(survivor.browser)).resolves.toMatchObject({ checkpointRequested: true });

        const [stream] = await resource.db
          .select({ proof: opaqueStreams.snapshotProof })
          .from(opaqueStreams)
          .where(eq(opaqueStreams.scopeId, target.scopeId));

        expect(stream.proof).toMatchObject({
          proof: {
            head,
            authorization: {
              deviceId: survivor.proof.deviceId,
              epoch: current.pin.epoch,
              key: { generation: 2 },
            },
          },
        });
      }

      await pull(returning.browser);

      const recovered = await state(returning.browser, objectId);

      expect(recovered).toEqual({
        pin: { ...head, epoch: current.pin.epoch, generation: current.key.generation },
        pending,
        needsReview: true,
        unit: remote.writes[0].envelope,
      });

      await expect(flush(returning.browser)).rejects.toThrow('revision-conflict');

      await expect(state(returning.browser, objectId)).resolves.toEqual(recovered);

      const replacement = await stageBrowserWrite(returning.browser, objectId);

      expect(replacement.operationId).not.toBe(pending.operationId);

      await flush(returning.browser);

      await flush(returning.browser);

      await expect(state(returning.browser, objectId)).resolves.toMatchObject({
        pin: { cursor: head.cursor + 1 },
        pending: undefined,
        unit: replacement.writes[0].envelope,
      });

      const events = await resource.db.select({ cursor: opaqueEvents.cursor }).from(opaqueEvents).where(scope);

      expect(events).toEqual([{ cursor: head.cursor + 1 }]);
    } finally {
      await server.close();
    }
  },
  120_000,
);
