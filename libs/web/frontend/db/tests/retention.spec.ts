import { readFileSync } from 'node:fs';

import type { KeyDomain, MembershipPin, SyncEvent, SyncPin, SyncRecovery } from '@visomi-stack/shared-db';
import { describe, expect, it } from 'vitest';

import type { PendingWrite } from '../src/lib/sync/replica';

import { browser, prepare, vector as loadVector, type FixtureWindow } from './support/browser';

const fixture = (file: string) =>
  JSON.parse(readFileSync(new URL(`../../../../shared/db/fixtures/${file}.json`, import.meta.url), 'utf8'));
const vectors = fixture('checkpoint-v1') as {
  key: KeyDomain;
  membership: { ownerId: string };
  membershipPin: MembershipPin;
  dataKeyHex: string;
  live: SyncRecovery;
  deleted: SyncRecovery;
  negative: { id: string; response: SyncRecovery; pin?: SyncPin; expected: string }[];
};
const initialEvent = (fixture('sync-v2') as { events: { first: SyncEvent } }).events.first;

describe('actual Chromium expired synchronization horizon', () => {
  it('verifies public checkpoint vectors and installs a snapshot and tail atomically on two replicas', async () => {
    const page = await browser.newPage();

    try {
      await prepare(page);

      const result = await page.evaluate(
        async ({ vectors: v, first }) => {
          const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
          const cryptoPort = api.membershipCrypto(crypto);
          const membershipHead = await contracts.verifyMembershipLog(
            cryptoPort,
            v.membership,
            v.membershipPin,
            v.membership.ownerId,
            v.key,
          );
          const membership = {
            head: membershipHead,
            records: contracts.membershipLogSchema.parse(v.membership).records,
          };
          const { target } = first.envelope.context;
          const cipher = new api.WebCryptoCipher(crypto);
          const key = await cipher.importDataKey(
            Uint8Array.from(v.dataKeyHex.match(/../g)!, (byte) => parseInt(byte, 16)),
          );
          const authenticate = async (envelope: typeof first.envelope) => {
            await cipher.open(key, envelope.context, envelope);
          };
          const session = 'synthetic-checkpoint';
          const expired = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
          const fresh = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
          const initial = await fresh.pin(session);
          const verifiedLive = await contracts.verifySyncRecovery(v.live, {
            pin: initial,
            key: v.key,
            target,
            crypto: cryptoPort,
            membership,
            authenticate,
          });
          const negative = await Promise.all(
            v.negative.map(async ({ id, response, expected, pin }) => {
              try {
                await contracts.verifySyncRecovery(response, {
                  pin: pin ?? initial,
                  key: v.key,
                  target,
                  crypto: cryptoPort,
                  membership,
                  authenticate,
                });

                return { id, passed: false };
              } catch (error) {
                return { id, passed: error instanceof contracts.CryptoContractError && error.code === expected };
              }
            }),
          );
          const prior = { cursor: first.cursor, checkpoint: first.checkpoint, generation: 1, epoch: 1 };

          await expired.commit(session, initial, prior, [first]);

          const object = first.envelope.context.objectId;
          const operationId = contracts.createOperationId(crypto);
          const pendingEnvelope = await cipher.seal(
            key,
            {
              ...first.envelope.context,
              revision: 2,
              previousCheckpoint: first.checkpoint,
            },
            new TextEncoder().encode('Synthetic offline edit'),
          );
          const pending: PendingWrite = {
            protocol: 2,
            operationId,
            writes: [{ expectedRevision: 1, envelope: pendingEnvelope }],
            head: { cursor: prior.cursor, checkpoint: prior.checkpoint },
            authorization: {
              key: v.key,
              target,
              deviceId: v.deleted.proof.authorization.deviceId,
              operationId,
              epoch: 1,
              action: 'sync',
              bodyHash: api.encodeBytes(new Uint8Array(32)),
              signature: api.encodeBytes(new Uint8Array(64)),
            },
          };

          await expired.enqueue(session, pending);

          const head = v.deleted.proof.head;
          const another = crypto.randomUUID();
          const tail = async (objectId: string) => {
            const context = { ...first.envelope.context, objectId, previousCheckpoint: head.checkpoint };
            const envelope = await cipher.seal(key, context, new TextEncoder().encode('Synthetic tail'));
            const cursor = head.cursor + 1;
            const checkpoint = await cryptoPort.digest(
              contracts.syncCheckpointMessage(cursor, head.checkpoint, envelope),
            );

            return {
              protocol: 2,
              generation: 1,
              epoch: 1,
              phase: 'ready',
              head: { cursor, checkpoint },
              events: [{ cursor, checkpoint, previousCheckpoint: head.checkpoint, envelope }],
              more: false,
            };
          };
          const staleWrite = await tail(object);
          const continued = await tail(another);
          const continuation = { ...continued, checkpointRequested: true };
          let interrupt = true;
          let pushes = 0;
          const publications: { head: typeof head; stateDigest: string }[] = [];
          const replica = (store: typeof fresh) =>
            new api.SyncReplica(session, v.key, target, {
              store,
              digest: cryptoPort.digest,
              authenticate,
              transport: {
                pull: async (requested) => {
                  if (requested.cursor < head.cursor) {
                    return v.deleted;
                  }

                  return interrupt ? staleWrite : continuation;
                },
                push: async () => {
                  pushes++;
                },
              },
              checkpoints: {
                crypto: cryptoPort,
                membership: () => membership,
                deviceId: v.deleted.proof.authorization.deviceId,
                publish: async (position, stateDigest) => {
                  publications.push({ head: position, stateDigest });
                },
              },
            });
          const recovering = replica(expired);
          const failure = async (work: () => Promise<unknown>) => {
            try {
              await work();

              return null;
            } catch (error) {
              return error instanceof contracts.VaultError ? error.code : 'unexpected';
            }
          };
          // The tail fails its revision check after the snapshot transaction has started writing fences.
          const interrupted = await failure(() => recovering.pull(true));
          const [pin, previousEnvelope, originalPending, needsRebase] = await Promise.all([
            expired.pin(session),
            expired.unit(session, object),
            expired.pending(session),
            expired.requiresRebase(session, operationId),
          ]);
          const beforeRetry = { pin, envelope: previousEnvelope, pending: originalPending, needsRebase };

          interrupt = false;

          await Promise.all([recovering.pull(true), replica(fresh).pull(true)]);

          const stores = [];

          for (const store of [expired, fresh]) {
            const [storedPin, fence, deleted, added] = await Promise.all([
              store.pin(session),
              store.revision(session, object),
              store.unit(session, object),
              store.unit(session, another),
            ]);

            stores.push({ pin: storedPin, fence, deleted, added });
          }

          const flush = await failure(() => recovering.flush());
          const retained = await expired.pending(session);
          const rebasedId = contracts.createOperationId(crypto);
          const rebasedEnvelope = await cipher.seal(
            key,
            {
              ...pendingEnvelope.context,
              revision: 3,
              previousCheckpoint: continuation.head.checkpoint,
            },
            new TextEncoder().encode('Synthetic explicitly rebased edit'),
          );
          const rebased = {
            ...pending,
            operationId: rebasedId,
            head: continuation.head,
            writes: [{ expectedRevision: 2, envelope: rebasedEnvelope }],
            authorization: { ...pending.authorization, operationId: rebasedId },
          };
          const automatic = await failure(() => recovering.resolve(operationId, rebased, true));

          await recovering.resolve(operationId, rebased);

          const resolved = await expired.pending(session);
          const expectedUnits = [...v.deleted.units, contracts.syncStateUnit(continuation.events[0].envelope)].sort(
            (a, b) => (a.objectId < b.objectId ? -1 : 1),
          );
          const publishedDigest = await contracts.syncStateDigest(
            expectedUnits,
            continuation.head,
            v.key,
            target,
            cryptoPort.digest,
          );

          expired.close();
          fresh.close();

          return {
            verifiedLive,
            negative,
            interrupted,
            beforeRetry,
            prior,
            pending,
            retained,
            automatic,
            resolved,
            rebased,
            stores,
            continuation,
            flush,
            pushes,
            publications,
            publishedDigest,
          };
        },
        { vectors, first: initialEvent },
      );

      expect(result.verifiedLive).toEqual(vectors.live);
      expect(result.negative).toEqual(vectors.negative.map(({ id }) => ({ id, passed: true })));
      expect(result.interrupted).toBe('revision-conflict');
      expect(result.beforeRetry).toEqual({
        pin: result.prior,
        envelope: initialEvent.envelope,
        pending: result.pending,
        needsRebase: false,
      });
      const current = {
        pin: { ...result.continuation.head, generation: 1, epoch: 1 },
        fence: 2,
        deleted: undefined,
        added: result.continuation.events[0].envelope,
      };

      expect(result.stores).toEqual([current, current]);
      expect(result.retained).toEqual(result.pending);
      expect([result.flush, result.pushes]).toEqual(['revision-conflict', 0]);
      expect(result.automatic).toBe('revision-conflict');
      expect(result.resolved).toEqual(result.rebased);
      const publication = { head: result.continuation.head, stateDigest: result.publishedDigest };

      expect(result.publications).toEqual([publication, publication]);
    } finally {
      await page.close();
    }
  });

  it('preserves the trusted pin and exact encrypted outbox on history/operation expiry without resetting or rebasing', async () => {
    const page = await browser.newPage();

    try {
      await prepare(page);

      const result = await page.evaluate(
        async ({ vector }) => {
          const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
          const store = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
          const cipher = new api.WebCryptoCipher(crypto);
          const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
          const envelope = await cipher.seal(
            key,
            vector.data.context,
            new TextEncoder().encode('Synthetic verified version'),
          );
          const hash = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(contracts.syncCheckpointMessage(1, null, envelope)),
          );
          const checkpoint = api.encodeBytes(new Uint8Array(hash));
          const empty = await store.pin('synthetic-retention');
          const pin = { cursor: 1, checkpoint, generation: 1, epoch: 1 };

          await store.commit('synthetic-retention', empty, pin, [
            { cursor: 1, checkpoint, previousCheckpoint: null, envelope },
          ]);

          const pendingEnvelope = await cipher.seal(
            key,
            { ...envelope.context, revision: 2, previousCheckpoint: checkpoint },
            new TextEncoder().encode('Synthetic pending version'),
          );
          const operationId = contracts.createOperationId(crypto, Date.now() - 31 * contracts.retentionDayMs);
          const pending: PendingWrite = {
            protocol: 2,
            operationId,
            writes: [{ expectedRevision: 1, envelope: pendingEnvelope }],
            head: { cursor: 1, checkpoint },
            authorization: {
              key: envelope.context.key,
              target: envelope.context.target,
              deviceId: crypto.randomUUID(),
              operationId,
              epoch: 1,
              action: 'sync',
              bodyHash: api.encodeBytes(new Uint8Array(32)),
              signature: api.encodeBytes(new Uint8Array(64)),
            },
          };
          let pullHead: unknown;
          let pushBody: unknown;
          const replica = new api.SyncReplica('synthetic-retention', envelope.context.key, envelope.context.target, {
            store,
            transport: {
              pull: async (head) => {
                pullHead = head;

                throw new Error('sync_history_expired');
              },
              push: async (value) => {
                pushBody = value;

                throw new Error('operation_expired');
              },
            },
            digest: api.webCryptoDigest(crypto),
            authenticate: async () => {
              throw new Error('synthetic_unexpected_authentication');
            },
          });

          await replica.enqueue(pending);

          const failures: string[] = [];

          for (const work of [() => replica.pull(), () => replica.flush()]) {
            try {
              await work();
            } catch (error) {
              failures.push((error as Error).message);
            }
          }

          const afterPin = await store.pin('synthetic-retention');
          const afterPending = await store.pending('synthetic-retention');

          store.close();

          return {
            failures,
            pinPreserved: JSON.stringify(pin) === JSON.stringify(afterPin),
            pendingPreserved: JSON.stringify(contracts.syncBatchSchema.parse(pending)) === JSON.stringify(afterPending),
            requestedHead: pullHead,
            exactRequest: JSON.stringify(pushBody) === JSON.stringify(contracts.syncBatchSchema.parse(pending)),
            checkpoint,
          };
        },
        { vector: loadVector },
      );

      expect(result.failures).toEqual(['sync_history_expired', 'operation_expired']);
      expect(result.pinPreserved).toBe(true);
      expect(result.pendingPreserved).toBe(true);
      expect(result.exactRequest).toBe(true);
      expect(result.requestedHead).toEqual({ cursor: 1, checkpoint: result.checkpoint });
    } finally {
      await page.close();
    }
  });
});
