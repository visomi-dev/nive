import { expect, it } from 'vitest';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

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

      reopened.close();

      return { pushed, partial, firstRevision, retained: queued?.operationId === operationId, pending, secondRevision };
    }, vector.data);

    expect(result).toEqual({
      pushed: true,
      partial: false,
      firstRevision: 1,
      retained: true,
      pending: undefined,
      secondRevision: 1,
    });
  } finally {
    await page.close();
  }
});
