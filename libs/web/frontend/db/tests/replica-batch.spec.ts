import { syncWriteSchema } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

it('writes protocol-1 outbox rows that an older tab can parse before and after claiming or observing them', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const rows = await page.evaluate(async ({ context }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const stream = 'synthetic-single';
      const head = { cursor: 0, checkpoint: null };
      const pin = { ...head, epoch: 1, generation: 1 };
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const envelope = await cipher.seal(key, context, new TextEncoder().encode('Synthetic single write'));
      const operationId = contracts.createOperationId(crypto);
      const value = contracts.syncWriteSchema.parse({
        protocol: 1,
        operationId,
        head,
        envelope,
        expectedRevision: 0,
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
      });
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(`visomi-sync:${owner}`);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const read = () =>
        new Promise<unknown>((resolve, reject) => {
          const request = database.transaction('outbox').objectStore('outbox').get(stream);

          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });

      try {
        await storage.enqueue(stream, value, pin);

        const queued = await read();

        await storage.claimPending(stream);

        const claimed = await read();
        const checkpoint = await api.webCryptoDigest(crypto)(contracts.syncCheckpointMessage(1, null, envelope));
        const next = { ...pin, cursor: 1, checkpoint };

        await storage.commit(stream, pin, next, [{ cursor: 1, checkpoint, previousCheckpoint: null, envelope }]);

        const observed = await read();

        return [queued, claimed, observed];
      } finally {
        database.close();
        storage.close();
      }
    }, vector.data);

    const previousOutbox = z.strictObject({
      value: syncWriteSchema,
      seen: z.boolean(),
      draft: z.boolean().optional(),
      needsRebase: z.literal(true).optional(),
    });

    expect(rows.map((row) => previousOutbox.parse(row))).toMatchObject([
      { seen: false, draft: true },
      { seen: false, draft: false },
      { seen: true, draft: false },
    ]);
  } finally {
    await page.close();
  }
});

it('keeps an IndexedDB batch until all its authenticated events have been committed', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ context }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const stream = 'synthetic-batch';
      const head = { cursor: 0, checkpoint: null };
      const firstStorage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const digest = api.webCryptoDigest(crypto);
      const first = await cipher.seal(key, context, new TextEncoder().encode('Synthetic first member'));
      const checkpoint = await digest(contracts.syncCheckpointMessage(1, null, first));
      const second = await cipher.seal(
        key,
        { ...context, objectId: crypto.randomUUID(), previousCheckpoint: checkpoint },
        new TextEncoder().encode('Synthetic second member'),
      );
      const finalCheckpoint = await digest(contracts.syncCheckpointMessage(2, checkpoint, second));
      const end = { cursor: 2, checkpoint: finalCheckpoint };
      const operationId = contracts.createOperationId(crypto);
      const batch = contracts.syncBatchSchema.parse({
        protocol: 2,
        operationId,
        head,
        writes: [first, second].map((envelope) => ({ expectedRevision: 0, envelope })),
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
      });
      const events = [
        { cursor: 1, checkpoint, previousCheckpoint: null, envelope: first },
        { ...end, previousCheckpoint: checkpoint, envelope: second },
      ];
      let pushed = false;
      let failSecond = true;
      const replica = (storage: typeof firstStorage) =>
        new api.SyncReplica(stream, context.key, context.target, {
          store: storage,
          digest,
          authenticate: async (envelope) => {
            const clear = await cipher.open(key, envelope.context, envelope);

            clear.fill(0);
          },
          transport: {
            async push(value) {
              pushed = JSON.stringify(value) === JSON.stringify(batch);

              return { ...end, protocol: 2 };
            },
            async pull(position) {
              if (position.cursor === 1 && failSecond) {
                throw new Error('synthetic_unavailable');
              }

              return {
                protocol: 2,
                phase: 'ready',
                epoch: 1,
                generation: 1,
                head: end,
                more: position.cursor === 0,
                events: [events[position.cursor]],
              };
            },
          },
        });
      const initial = replica(firstStorage);

      await initial.enqueue(batch);

      try {
        await initial.flush();
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'synthetic_unavailable') {
          throw error;
        }
      }

      const partial = await firstStorage.pendingSeen(stream, operationId);
      const firstRevision = await firstStorage.revision(stream, first.context.objectId);

      firstStorage.close();

      const reopened = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const queued = await reopened.pending(stream);

      failSecond = false;

      await replica(reopened).flush();

      const pending = await reopened.pending(stream);
      const secondRevision = await reopened.revision(stream, second.context.objectId);

      // Recovery can replace the events before the client has seen the receipt.
      const recoveredStream = 'synthetic-recovered-batch';
      const recoveredPin = { ...end, generation: 1, epoch: 1 };
      const signal = new AbortController().signal;

      await reopened.enqueue(recoveredStream, batch);

      const beforeRecovery = await reopened.pin(recoveredStream);

      await reopened.commit(recoveredStream, beforeRecovery, recoveredPin, [], {
        units: [first, second].map(contracts.syncStateUnit),
        signal,
      });

      await reopened.acknowledged(recoveredStream, operationId);

      const recoveredPending = await reopened.pending(recoveredStream);

      const deleteStream = 'synthetic-recovered-deletes';
      const deletes = await Promise.all(
        [first, second].map((unit) => cipher.seal(key, { ...unit.context, kind: 'tombstone' }, new Uint8Array())),
      );
      const otherDeletes = await Promise.all(
        deletes.map((record) => cipher.seal(key, record.context, new Uint8Array())),
      );
      const deleteBatch = contracts.syncBatchSchema.parse({
        ...batch,
        writes: deletes.map((envelope) => ({ envelope, expectedRevision: 0 })),
      });

      await reopened.enqueue(deleteStream, deleteBatch);

      const beforeDeletes = await reopened.pin(deleteStream);

      await reopened.commit(deleteStream, beforeDeletes, recoveredPin, [], {
        units: otherDeletes.map(contracts.syncStateUnit),
        signal,
      });

      const deletesSeen = await reopened.pendingSeen(deleteStream, operationId);
      const deletesNeedRebase = await reopened.requiresRebase(deleteStream, operationId);

      reopened.close();

      return {
        pushed,
        partial,
        firstRevision,
        retained: queued?.operationId === operationId,
        pending,
        secondRevision,
        recoveredPending,
        deletesSeen,
        deletesNeedRebase,
      };
    }, vector.data);

    expect(result).toEqual({
      pushed: true,
      partial: false,
      firstRevision: 1,
      retained: true,
      pending: undefined,
      secondRevision: 1,
      recoveredPending: undefined,
      deletesSeen: false,
      deletesNeedRebase: true,
    });
  } finally {
    await page.close();
  }
});
