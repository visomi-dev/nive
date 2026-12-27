import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';
import { type KeyDomain } from '@visomi-stack/shared-db';

import { fixture } from './support/persistence';
import { browserServer, type FixtureHost } from './support/browser-server';
import {
  pushHead,
  boot,
  deliver,
  identity,
  membershipHead,
  push,
  request,
  transition,
  vaultBase,
} from './support/vault';

it('replays pre-rotation history on a newly approved device without resetting its checkpoint', async () => {
  const f = await fixture();
  const signer = identity();
  const first = await boot(f, signer);
  const objectId = randomUUID();
  const created = await f.owner.call(
    `${vaultBase(f.target)}/sync/push`,
    'POST',
    push(signer, first, { epoch: 1, revision: 1, id: objectId }),
  );

  expect(created.status).toBe(200);
  const firstHead = pushHead(created.body);
  const deletedId = randomUUID();
  const obsolete = await f.owner.call(
    `${vaultBase(f.target)}/sync/push`,
    'POST',
    push(signer, first, { head: firstHead, epoch: 1, revision: 1, id: deletedId }),
  );

  expect(obsolete.status).toBe(200);
  const tombstone = await f.owner.call(
    `${vaultBase(f.target)}/sync/push`,
    'POST',
    push(signer, first, {
      head: pushHead(obsolete.body),
      epoch: 1,
      revision: 2,
      id: deletedId,
      kind: 'tombstone',
    }),
  );

  expect(tombstone.status).toBe(200);
  const path = `${vaultBase(f.target)}/devices`;
  const temporary = identity();
  const tempProof = await request(f.owner, f.target, temporary);
  const tempApprovalHead = await membershipHead(f.owner, f.target);

  const tempApproval = await transition(signer, tempApprovalHead, {
    kind: 'approve',
    memberKind: 'device',
    proof: tempProof,
    delivery: deliver(tempProof),
  });

  await expect(f.owner.call(`${path}/approve`, 'POST', tempApproval)).resolves.toMatchObject({ status: 200 });

  const removeHead = await membershipHead(f.owner, f.target);

  const remove = await transition(signer, removeHead, {
    kind: 'revoke',
    deviceIds: [temporary.id],
  });

  await expect(f.owner.call(`${path}/revoke`, 'POST', remove)).resolves.toMatchObject({ status: 200 });

  const rotationHead = await membershipHead(f.owner, f.target);

  const rotation = await transition(signer, rotationHead, {
    kind: 'rotate',
    deliveries: [deliver(first, 2, Buffer.alloc(32, 23))],
  });

  await expect(f.owner.call(`${path}/rotate`, 'POST', rotation)).resolves.toMatchObject({ status: 200 });

  const rotated = await membershipHead(f.owner, f.target);
  const key: KeyDomain = { ...first.key, generation: 2 };
  const currentId = randomUUID();
  const current = await f.owner.call(
    `${vaultBase(f.target)}/sync/push`,
    'POST',
    push(signer, first, {
      head: pushHead(tombstone.body),
      epoch: rotated.pin.epoch,
      revision: 1,
      id: currentId,
      kind: 'record',
      generation: 2,
      plaintext: Buffer.from('Synthetic current generation'),
      rawDataKey: Buffer.alloc(32, 23),
    }),
  );

  expect(current.status).toBe(200);
  const currentHead = pushHead(current.body);
  const server = await browserServer();

  try {
    const browser = await server.client(f.owner.browserAuth.cookie);
    let proof = await browser.page.evaluate(
      async ({ key: domainKey, csrf, path: targetPath, ownerId }) => {
        const host = globalThis as FixtureHost;
        const { api, contracts } = host.modules;
        const environment = {
          origin: location.origin,
          rpId: location.hostname,
          credentials: navigator.credentials,
          crypto,
        };
        const methodId = await api.createPrfCredential(environment, new AbortController().signal);
        const binding = {
          key: domainKey,
          ownerId,
          deviceId: crypto.randomUUID(),
          method: 'passkey-prf' as const,
          use: 'personal' as const,
          methodId,
          origin: location.origin,
        };
        const vaultStorage = await api.IndexedDbVaultStorage.open(indexedDB, ownerId);
        const vault = new api.BrowserVault(
          ownerId,
          vaultStorage,
          new api.PrfUnlock(environment),
          new api.WebCryptoCipher(crypto),
        );
        const custodyStorage = await api.IndexedDbVaultStorage.open(indexedDB, ownerId);
        const custody = new api.DeviceCustody(custodyStorage, binding, new api.PrfUnlock(environment), crypto);

        await custody.unlock(true);

        const keys = await custody.publicKeys();
        const response = await fetch(`${targetPath}/devices/request`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
          body: JSON.stringify({ deviceId: binding.deviceId, keys }),
        });
        const raw = await response.json();
        const challenge = await custody.prove(contracts.deviceChallengeSchema.parse(raw));
        const storage = await api.IndexedDbReplicaStorage.open(indexedDB, ownerId);

        host.client = { binding, vault, custody, challenge, storage, csrf, path: targetPath };

        return challenge;
      },
      { key, csrf: f.owner.browserAuth.csrf, ownerId: f.owner.actor.principal.id, path: `/api${vaultBase(f.target)}` },
    );
    const incomplete = await transition(signer, rotated, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof, 2, Buffer.alloc(32, 23)),
    });
    const missing = await f.owner.call(`${path}/approve`, 'POST', incomplete);

    expect(missing.status).toBe(409);
    expect(missing.body).toEqual({ error: 'device_history_required' });

    // Failed attempts consume their challenge. Obtain a fresh proof without replacing the local identity.
    const fresh = await f.owner.call(`${vaultBase(f.target)}/devices/request`, 'POST', {
      deviceId: proof.deviceId,
      keys: proof.keys,
    });

    expect(fresh.status).toBe(200);
    const nextProof = await browser.page.evaluate(async (raw) => {
      const {
        client,
        modules: { contracts },
      } = globalThis as FixtureHost;
      const deviceProof = await client.custody.prove(contracts.deviceChallengeSchema.parse(raw));

      client.challenge = deviceProof;

      return deviceProof;
    }, fresh.body);

    proof = nextProof;
    const approval = await transition(signer, rotated, {
      kind: 'approve',
      memberKind: 'device',
      proof,
      delivery: deliver(proof, 2, Buffer.alloc(32, 23)),
      history: [deliver(proof, 1)],
    });

    await expect(f.owner.call(`${path}/approve`, 'POST', approval)).resolves.toMatchObject({ status: 200 });

    const result = await browser.page.evaluate(
      async ({ membershipPin, objectId: targetObjectId, deletedId: deletedObjectId, currentId: currentObjectId }) => {
        const {
          client,
          modules: { api, contracts, signFixturePull },
        } = globalThis as FixtureHost;
        const response = await fetch(`${client.path}/devices/${client.binding.deviceId}/delivery`);
        const responseBody = await response.json();

        const approved = contracts.membershipRecordSchema.parse(responseBody);
        const response2 = await fetch(`${client.path}/devices`);

        const roster = await response2.json();
        const log = contracts.membershipLogSchema.parse(roster.membership);
        const verified = await contracts.verifyMembershipLog(
          api.membershipCrypto(crypto),
          log,
          membershipPin,
          client.binding.ownerId,
          client.binding.key,
        );
        const { change } = approved.payload;

        if (
          change.kind !== 'approve' ||
          !verified.members.has(client.binding.deviceId) ||
          log.records.every((record) => !(record.next === approved.next && record.signature === approved.signature))
        ) {
          throw new Error('synthetic_enrollment_required');
        }

        const fingerprint = await new api.WebCryptoDevices(crypto).fingerprint(client.challenge);
        const expected = {
          key: client.binding.key,
          ownerId: client.binding.ownerId,
          deviceId: client.binding.deviceId,
          requestId: client.challenge.requestId,
          challenge: client.challenge.challenge,
          fingerprint,
          encryption: client.challenge.keys.encryption,
        };
        const raw = await client.custody.openMembership(expected, change.delivery);

        try {
          await client.vault.install(client.binding, raw);
        } finally {
          raw.fill(0);
        }

        const id = api.replicaId(client.binding.ownerId, client.binding.key, client.binding.key.scope);
        let rewind: { generation?: number; epoch?: number } = {};
        const replica = new api.SyncReplica(id, client.binding.key, client.binding.key.scope, {
          store: client.storage,
          transport: {
            pull: async (head, signal) => {
              const pull = await signFixturePull(client, head, approved.payload.epoch);
              const syncResponse = await fetch(`${client.path}/sync/pull`, {
                method: 'POST',
                signal,
                headers: { 'content-type': 'application/json', 'x-csrf-token': client.csrf },
                body: JSON.stringify(pull),
              });
              const syncBody = await syncResponse.json();

              if (!syncResponse.ok) {
                throw new Error(syncBody.error);
              }

              return { ...syncBody, ...rewind };
            },
            push: async (value, signal) => {
              const syncResponse = await fetch(`${client.path}/sync/push`, {
                method: 'POST',
                signal,
                headers: { 'content-type': 'application/json', 'x-csrf-token': client.csrf },
                body: JSON.stringify(value),
              });
              const syncBody = await syncResponse.json();

              if (!syncResponse.ok) {
                throw new Error(syncBody.error);
              }

              return syncBody;
            },
          },
          digest: api.webCryptoDigest(crypto),
          authenticate: async (envelope) => {
            const clear = await client.vault.decrypt(envelope.context, envelope);

            clear.fill(0);
          },
          minimumEpoch: approved.payload.epoch,
        });

        client.replica = replica;
        const makeWrite = async (
          recordObjectId: string,
          revision: number,
          head: { cursor: number; checkpoint?: string | null },
          text: string,
        ) => {
          const bytes = new TextEncoder().encode(text);
          let envelope;

          try {
            const encrypted = await client.vault.encrypt(
              {
                key: client.binding.key,
                target: client.binding.key.scope,
                objectId: recordObjectId,
                revision,
                schemaVersion: 1,
                kind: 'record',
                previousCheckpoint: head.checkpoint ?? null,
              },
              bytes,
            );

            envelope = encrypted;
          } finally {
            bytes.fill(0);
          }

          const operationId = contracts.createOperationId(crypto);
          const body = {
            protocol: 2 as const,
            operationId,
            writes: [{ expectedRevision: revision - 1, envelope }],
            head: { cursor: head.cursor, checkpoint: head.checkpoint ?? null },
          };
          const digest = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(JSON.stringify(contracts.syncBatchBody(body))),
          );
          const authorization = await client.custody.sign({
            key: client.binding.key,
            target: envelope.context.target,
            deviceId: client.binding.deviceId,
            operationId,
            epoch: approved.payload.epoch,
            action: 'sync',
            bodyHash: api.encodeBytes(new Uint8Array(digest)),
          });

          return contracts.syncBatchSchema.parse({ ...body, authorization });
        };
        const pending = await makeWrite(
          crypto.randomUUID(),
          1,
          { cursor: 0, checkpoint: null },
          'Synthetic pending recipient edit',
        );

        await client.storage.advanceControl(id, {
          generation: client.binding.key.generation,
          epoch: approved.payload.epoch,
        });

        await replica.enqueue(pending);

        let missingKey = '';

        try {
          await replica.pull();
        } catch (error) {
          missingKey = (error as { code: string }).code;
        }

        const before = await client.storage.pin(id);

        await client.vault.unlock(client.binding);

        for (const historical of change.history ?? []) {
          const openedMembership = await client.custody.openMembership(
            { ...expected, key: historical.binding.key },
            historical,
          );

          try {
            await client.vault.installHistory(historical.binding.key, openedMembership);
          } finally {
            openedMembership.fill(0);
          }
        }

        const rollback: string[] = [];

        for (const advertised of [{ generation: 1 }, { epoch: approved.payload.epoch - 1 }]) {
          rewind = advertised;

          try {
            await replica.pull();
          } catch (error) {
            rollback.push((error as { code: string }).code);
          }
        }

        const afterRollback = await client.storage.pin(id);

        rewind = {};

        await replica.pull();

        const unit = await client.storage.unit(id, targetObjectId);
        const clear = await client.vault.decrypt(unit!.context, unit!);
        const text = new TextDecoder().decode(clear);

        clear.fill(0);

        const pin = await client.storage.pin(id);
        const deleted = await client.storage.unit(id, deletedObjectId);
        const latest = await client.storage.unit(id, currentObjectId);
        const currentClear = await client.vault.decrypt(latest!.context, latest!);
        const pendingAfter = await client.storage.pending(id);

        currentClear.fill(0);

        // This is an explicit fixture decision, never part of pull/retry or bootstrap.
        await replica.resolve(pending.operationId, null);

        const changed = await makeWrite(targetObjectId, 2, pin, 'Synthetic new recipient write');

        await replica.enqueue(changed);

        await replica.flush();

        const published = await client.storage.pin(id);
        const afterFlush = await client.storage.pending(id);
        const changedUnit = await client.storage.unit(id, targetObjectId);
        const changedClear = await client.vault.decrypt(changedUnit!.context, changedUnit!);

        try {
          return {
            text,
            changedText: new TextDecoder().decode(changedClear),
            pin,
            before,
            missingKey,
            rollback,
            afterRollback,
            deleted: deleted?.context.kind,
            current: latest?.context.key.generation,
            preservedPending: JSON.stringify(pending) === JSON.stringify(pendingAfter),
            published,
            acknowledged: afterFlush === undefined,
          };
        } finally {
          changedClear.fill(0);
        }
      },
      { membershipPin: rotated.pin, objectId, deletedId, currentId },
    );

    expect(result.text).toBe('Synthetic secret payload');
    expect(result.changedText).toBe('Synthetic new recipient write');
    expect(result.missingKey).toBe('recovery-required');
    expect(result.before).toEqual({ cursor: 0, checkpoint: null, generation: 2, epoch: approval.payload.epoch });
    expect(result.rollback).toEqual(['context-mismatch', 'context-mismatch']);
    expect(result.afterRollback).toEqual(result.before);
    expect(result.deleted).toBe('tombstone');
    expect(result.current).toBe(2);
    expect(result.pin).toMatchObject({ ...currentHead, generation: 2, epoch: approval.payload.epoch });
    expect(result.preservedPending).toBe(true);
    expect(result.acknowledged).toBe(true);
    expect(result.published).toMatchObject({ cursor: 5, generation: 2, epoch: approval.payload.epoch });

    const revokeHead = await membershipHead(f.owner, f.target);

    const revoke = await transition(signer, revokeHead, {
      kind: 'revoke',
      deviceIds: [proof.deviceId],
    });

    await expect(f.owner.call(`${path}/revoke`, 'POST', revoke)).resolves.toMatchObject({ status: 200 });

    const nextHead = await membershipHead(f.owner, f.target);

    const next = await transition(signer, nextHead, {
      kind: 'rotate',
      deliveries: [deliver(first, 3, Buffer.alloc(32, 31))],
    });

    await expect(f.owner.call(`${path}/rotate`, 'POST', next)).resolves.toMatchObject({ status: 200 });

    const future = await f.owner.call(
      `${vaultBase(f.target)}/sync/push`,
      'POST',
      push(signer, first, {
        head: { cursor: result.published.cursor, checkpoint: result.published.checkpoint },
        epoch: next.payload.epoch,
        revision: 3,
        id: objectId,
        kind: 'record',
        generation: 3,
        plaintext: Buffer.from('Synthetic revoked-device exclusion'),
        rawDataKey: Buffer.alloc(32, 31),
      }),
    );

    expect(future.status).toBe(200);
    const denied = await f.owner.call(`${vaultBase(f.target)}/devices/${proof.deviceId}/delivery`);

    expect(denied.status).toBe(404);
    expect(denied.body).toEqual({ error: 'device_delivery_unavailable' });
    const isolated = await browser.page.evaluate(async () => {
      const {
        client,
        modules: { api },
      } = globalThis as FixtureHost;
      const id = api.replicaId(client.binding.ownerId, client.binding.key, client.binding.key.scope);
      let code = '';

      try {
        await client.replica!.pull();
      } catch (error) {
        code = error instanceof Error ? error.message : 'unexpected';
      }

      const pin = await client.storage.pin(id);

      return { code, pin };
    });

    expect(isolated.code).toBe('device_state_conflict');
    expect(isolated.pin).toEqual(result.published);
  } finally {
    await server.close();
  }
}, 120_000);
