import { describe, expect, it } from 'vitest';
import type { DataEnvelope, SyncEvent } from '@visomi-stack/shared-db';

import type { PendingWrite } from '../src/lib/sync/replica';

import { browser, prepare, vector as loadVector, type FixtureWindow } from './support/browser';

describe('actual Chromium ciphertext replicas', () => {
  it('requires an explicit matching operation to rebase or discard a conflicting encrypted outbox', async () => {
    const page = await browser.newPage();

    try {
      await prepare(page);

      const result = await page.evaluate(
        async ({ vector }) => {
          const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
          const storage = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
          const cipher = new api.WebCryptoCipher(crypto);
          const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
          const context = vector.data.context;
          const local = await cipher.seal(key, context, new TextEncoder().encode('Synthetic pending version'));
          const remote = await cipher.seal(key, context, new TextEncoder().encode('Synthetic remote version'));
          const checkpointBytes = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(contracts.syncCheckpointMessage(1, null, remote)),
          );
          const checkpoint = api.encodeBytes(new Uint8Array(checkpointBytes));
          const pendingFor = (
            envelope: DataEnvelope,
            head = { cursor: 0, checkpoint: null as string | null },
          ): PendingWrite => {
            const operationId = contracts.createOperationId(crypto);

            return {
              protocol: 2,
              operationId,
              writes: [{ expectedRevision: envelope.context.revision - 1, envelope }],
              head,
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
          };
          const pending = pendingFor(local);
          const replica = new api.SyncReplica('conflict', context.key, context.target, {
            store: storage,
            transport: {
              async push() {
                throw new Error('synthetic_conflict');
              },
              async pull() {
                return {
                  protocol: 2,
                  generation: 1,
                  epoch: 1,
                  phase: 'ready',
                  head: { cursor: 1, checkpoint },
                  events: [{ cursor: 1, checkpoint, previousCheckpoint: null, envelope: remote }],
                  more: false,
                };
              },
            },
            digest: api.webCryptoDigest(crypto),
            authenticate: async (envelope) => {
              const clear = await cipher.open(key, envelope.context, envelope);

              clear.fill(0);
            },
          });

          await replica.enqueue(pending, () => undefined);

          await replica.pull();

          let wrongOperation = '';

          try {
            await replica.resolve(crypto.randomUUID(), null);
          } catch (error) {
            wrongOperation = (error as { code: string }).code;
          }
          const preserved = await storage.pending('conflict');
          let oldHead = '';

          try {
            await replica.resolve(pending.operationId, pendingFor(local));
          } catch (error) {
            oldHead = (error as { code: string }).code;
          }
          const rebased = await cipher.seal(
            key,
            { ...context, revision: 2, previousCheckpoint: checkpoint },
            new TextEncoder().encode('Synthetic pending version'),
          );
          const replacement = pendingFor(rebased, { cursor: 1, checkpoint });

          await replica.resolve(pending.operationId, replacement);

          const updated = await storage.pending('conflict');

          await replica.resolve(replacement.operationId, null);

          let staleEnqueue = '';

          try {
            await replica.enqueue(pending, () => undefined);
          } catch (error) {
            staleEnqueue = (error as { code: string }).code;
          }

          let deniedEnqueue = '';

          try {
            await replica.enqueue(replacement, () => {
              throw new contracts.VaultError('stale-operation');
            });
          } catch (error) {
            deniedEnqueue = (error as { code: string }).code;
          }

          const empty = await storage.pending('conflict');
          const current = await storage.unit('conflict', context.objectId);

          storage.close();

          return {
            wrongOperation,
            staleEnqueue,
            deniedEnqueue,
            preserved: preserved?.operationId === pending.operationId,
            oldHead,
            replaced: updated?.operationId === replacement.operationId,
            discarded: empty === undefined,
            synchronizedCiphertextPreserved: current?.ciphertext === remote.ciphertext,
          };
        },
        { vector: loadVector },
      );

      expect(result).toEqual({
        wrongOperation: 'revision-conflict',
        staleEnqueue: 'revision-conflict',
        deniedEnqueue: 'stale-operation',
        preserved: true,
        oldHead: 'revision-conflict',
        replaced: true,
        discarded: true,
        synchronizedCiphertextPreserved: true,
      });
    } finally {
      await page.close();
    }
  });
  it('authenticates history before atomic pins, propagates tombstones and rejects rollback/corruption across restart', async () => {
    const page = await browser.newPage();

    try {
      await prepare(page);

      const result = await page.evaluate(
        async ({ vector }) => {
          const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
          const cipher = new api.WebCryptoCipher(crypto);
          const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
          const base = vector.data.context;
          const owner = crypto.randomUUID();
          const firstStore = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
          const secondStore = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
          const events: SyncEvent[] = [];

          for (const kind of ['record', 'tombstone'] as const) {
            const previous = events.at(-1)?.checkpoint ?? null;
            const context = { ...base, revision: events.length + 1, kind, previousCheckpoint: previous };
            const envelope = await cipher.seal(
              key,
              context,
              new TextEncoder().encode(kind === 'record' ? 'Synthetic private replica' : ''),
            );
            const digest = await crypto.subtle.digest(
              'SHA-256',
              new TextEncoder().encode(contracts.syncCheckpointMessage(events.length + 1, previous, envelope)),
            );
            const checkpoint = api.encodeBytes(new Uint8Array(digest));

            events.push({ cursor: events.length + 1, checkpoint, previousCheckpoint: previous, envelope });
          }
          const head = { cursor: 2, checkpoint: events[1].checkpoint };
          let corrupt = true;
          let corruptSecond = false;
          let rollback = false;
          const transport = {
            async pull(pin: { cursor: number }) {
              const remaining = events.filter((event) => event.cursor > pin.cursor).slice(0, 1);
              const syncPage = {
                protocol: 2,
                generation: 1,
                epoch: 1,
                phase: 'ready',
                head: rollback ? { cursor: 0, checkpoint: null } : head,
                events: remaining,
                more: remaining.at(-1)?.cursor === 1,
              };

              const nextEvent = remaining[0];

              if (nextEvent) {
                const shouldCorruptCheckpoint = corrupt || (corruptSecond && pin.cursor === 1);

                if (shouldCorruptCheckpoint) {
                  return { ...syncPage, events: [{ ...nextEvent, checkpoint: api.encodeBytes(new Uint8Array(32)) }] };
                }
              }

              return syncPage;
            },
            async push() {
              throw new Error('synthetic_offline');
            },
          };
          const authenticate = async (envelope: DataEnvelope) => {
            const clear = await cipher.open(key, envelope.context, envelope);

            clear.fill(0);
          };
          const first = new api.SyncReplica('synthetic-stream', base.key, base.target, {
            store: firstStore,
            transport,
            digest: api.webCryptoDigest(crypto),
            authenticate,
          });
          let corruptCode = '';

          try {
            await first.pull();
          } catch (error) {
            corruptCode = (error as { code: string }).code;
          }
          const unchanged = await firstStore.pin('synthetic-stream');

          corrupt = false;
          const part = await first.pull();

          corruptSecond = true;
          let existingCode = '';

          try {
            await first.pull(true);
          } catch (error) {
            existingCode = (error as { code: string }).code;
          }
          const retained = await firstStore.unit('synthetic-stream', base.objectId);
          const retainedPin = await firstStore.pin('synthetic-stream');

          corruptSecond = false;

          await first.pull();

          const second = new api.SyncReplica('synthetic-stream', base.key, base.target, {
            store: secondStore,
            transport,
            digest: api.webCryptoDigest(crypto),
            authenticate,
          });

          corruptSecond = true;
          let batchCode = '';

          try {
            await second.pull(true);
          } catch (error) {
            batchCode = (error as { code: string }).code;
          }
          const batchPin = await secondStore.pin('synthetic-stream');
          const premature = await secondStore.unit('synthetic-stream', base.objectId);

          corruptSecond = false;

          await second.pull(true);

          const unit = await secondStore.unit('synthetic-stream', base.objectId);

          firstStore.close();
          const reopened = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
          const pin = await reopened.pin('synthetic-stream');
          const restarted = new api.SyncReplica('synthetic-stream', base.key, base.target, {
            store: reopened,
            transport,
            digest: api.webCryptoDigest(crypto),
            authenticate,
          });

          rollback = true;
          let rollbackCode = '';

          try {
            await restarted.pull();
          } catch (error) {
            rollbackCode = (error as { code: string }).code;
          }
          const otherConnection = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
          const next = { ...pin, epoch: pin.epoch + 1 };
          const races = await Promise.allSettled([
            reopened.commit('synthetic-stream', pin, next, []),
            otherConnection.commit('synthetic-stream', pin, next, []),
          ]);
          const storedWire = JSON.stringify(unit);

          reopened.close();
          otherConnection.close();
          secondStore.close();

          return {
            corruptCode,
            unchanged,
            firstMore: part.more,
            existingCode,
            retained: retained?.ciphertext === events[0].envelope.ciphertext,
            retainedPin: retainedPin.cursor,
            batchCode,
            batchPin: batchPin.cursor,
            premature: premature !== undefined,
            pin,
            tombstone: unit?.context.kind,
            rollbackCode,
            writes: races.map((item) => item.status),
            plaintextPersisted: storedWire.includes('Synthetic private replica'),
          };
        },
        { vector: loadVector },
      );

      expect(result).toMatchObject({
        corruptCode: 'integrity-failure',
        unchanged: { cursor: 0, checkpoint: null },
        firstMore: true,
        existingCode: 'integrity-failure',
        retained: true,
        retainedPin: 1,
        batchCode: 'integrity-failure',
        batchPin: 0,
        premature: false,
        pin: { cursor: 2 },
        tombstone: 'tombstone',
        rollbackCode: 'context-mismatch',
        plaintextPersisted: false,
      });
      expect(result.writes.sort()).toEqual(['fulfilled', 'rejected']);
    } finally {
      await page.close();
    }
  });

  it('retains ciphertext outbox while offline or unobserved, and removes it only after exact authenticated history', async () => {
    const page = await browser.newPage();

    try {
      await prepare(page);

      const result = await page.evaluate(
        async ({ vector }) => {
          const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
          const storage = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
          const cipher = new api.WebCryptoCipher(crypto);
          const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
          const context = vector.data.context;
          const envelope = await cipher.seal(key, context, new TextEncoder().encode('Synthetic queued payload'));
          const digest = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(contracts.syncCheckpointMessage(1, null, envelope)),
          );
          const checkpoint = api.encodeBytes(new Uint8Array(digest));
          const operationId = contracts.createOperationId(crypto);
          const pending: PendingWrite = {
            protocol: 2,
            operationId,
            writes: [{ expectedRevision: 0, envelope }],
            head: { cursor: 0, checkpoint: null },
            authorization: {
              key: context.key,
              target: context.target,
              deviceId: crypto.randomUUID(),
              operationId,
              epoch: 1,
              action: 'sync',
              bodyHash: api.encodeBytes(new Uint8Array(32)),
              signature: api.encodeBytes(new Uint8Array(64)),
            },
          };
          let offline = true;
          let present = false;
          let pushes = 0;
          const transport = {
            async push(value: PendingWrite) {
              pushes++;

              if (offline) {
                throw new Error('synthetic_offline');
              }

              if (JSON.stringify(value) !== JSON.stringify(contracts.syncBatchSchema.parse(pending))) {
                throw new Error('synthetic_changed_retry');
              }

              return { cursor: 1, checkpoint };
            },
            async pull(head: { cursor: number }) {
              return {
                protocol: 2,
                generation: 1,
                epoch: 1,
                phase: 'ready',
                head: present ? { cursor: 1, checkpoint } : { cursor: 0, checkpoint: null },
                events:
                  present && head.cursor === 0 ? [{ cursor: 1, checkpoint, previousCheckpoint: null, envelope }] : [],
                more: false,
              };
            },
          };
          const replica = new api.SyncReplica('queue', context.key, context.target, {
            store: storage,
            transport,
            digest: api.webCryptoDigest(crypto),
            authenticate: async (eventEnvelope) => {
              const clear = await cipher.open(key, eventEnvelope.context, eventEnvelope);

              clear.fill(0);
            },
          });

          const draftId = contracts.createOperationId(crypto);
          const draftEnvelope = await cipher.seal(key, context, new TextEncoder().encode('Synthetic earlier draft'));
          const draft: PendingWrite = {
            ...pending,
            operationId: draftId,
            writes: [{ ...pending.writes[0], envelope: draftEnvelope }],
            authorization: { ...pending.authorization, operationId: draftId },
          };

          await replica.enqueue(draft, undefined, { editable: true });

          await replica.enqueue(pending, undefined, { replaceDraft: draftId, editable: true });

          const superseded = await replica.enqueue(draft, undefined, { replaceDraft: draftId }).then(
            () => '',
            (error: { code: string }) => error.code,
          );

          try {
            await replica.flush();
          } catch {
            /* Synthetic network outage. */
          }
          const offlinePending = await storage.pending('queue');
          const frozen = await replica.enqueue(draft, undefined, { replaceDraft: pending.operationId }).then(
            () => '',
            (error: { code: string }) => error.code,
          );

          offline = false;
          let unobserved = '';

          try {
            await replica.flush();
          } catch (error) {
            unobserved = (error as { code: string }).code;
          }
          const unobservedPending = await storage.pending('queue');

          present = true;

          await replica.flush();

          const empty = await storage.pending('queue');
          const pin = await storage.pin('queue');

          storage.close();

          return {
            offlinePresent: Boolean(offlinePending),
            frozen,
            superseded,
            unobserved,
            unobservedPresent: Boolean(unobservedPending),
            cleared: empty === undefined,
            pin,
            pushes,
          };
        },
        { vector: loadVector },
      );

      expect(result).toMatchObject({
        offlinePresent: true,
        frozen: 'revision-conflict',
        superseded: 'revision-conflict',
        unobserved: 'corrupt',
        unobservedPresent: true,
        cleared: true,
        pin: { cursor: 1 },
        pushes: 3,
      });
    } finally {
      await page.close();
    }
  });
});
