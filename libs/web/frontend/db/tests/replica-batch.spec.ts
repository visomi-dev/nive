import { dataEnvelopeSchema, maxSyncBatchWrites, syncPendingWriteSchema } from '@visomi-stack/shared-db';
import { expect, it } from 'vitest';
import { z } from 'zod';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

const histories = [
  [true, 'events'],
  [false, 'events'],
  [true, 'snapshot'],
  [false, 'snapshot'],
  [true, 'different snapshot ciphertext'],
  [true, 'previously observed before snapshot'],
] as const;

it.each(histories)('preserves v2 outbox and draft rows (editable: %s) after %s', async (draftEditable, source) => {
  const page = await browser.newPage();
  const fixture = { ...vector.data, editable: draftEditable, history: source };

  try {
    await prepare(page);

    const rows = await page.evaluate(async ({ context, editable, history }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const stream = 'synthetic-replica';
      const draftKey = 'synthetic-draft';
      const head = { cursor: 0, checkpoint: null };
      const pin = { ...head, epoch: 1, generation: 1 };
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const envelope = await cipher.seal(key, context, new TextEncoder().encode('Synthetic single write'));
      const operationId = contracts.createOperationId(crypto);
      const member = { envelope, expectedRevision: 0 };
      const value = contracts.syncPendingWriteSchema.parse({
        protocol: 2,
        writes: [member],
        operationId,
        head,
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
        const request = indexedDB.open(`visomi-sync:${owner}`, 1);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const read = (rowKey: IDBValidKey) =>
        new Promise<unknown>((resolve, reject) => {
          const request = database.transaction('outbox').objectStore('outbox').get(rowKey);

          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });

      try {
        const localDraftId = crypto.randomUUID();
        const draft = editable ? envelope : [envelope];
        const associationKey = ['local-draft', stream];

        await storage.saveLocalDraft(draftKey, undefined, draft, () => undefined, stream);

        await storage.enqueue(stream, value, pin, { localDraftId, ...(editable && { editable: true as const }) });

        const queued = await read(stream);
        const storedDraft = await read(JSON.stringify(['local-draft', draftKey]));

        await storage.claimPending(stream);

        const claimed = await read(stream);
        const digest = api.webCryptoDigest(crypto);
        const checkpoint = await digest(contracts.syncCheckpointMessage(1, null, envelope));
        const next = { ...pin, cursor: 1, checkpoint };

        const event = { cursor: 1, checkpoint, previousCheckpoint: null, envelope };
        const observedBeforeSnapshot = history === 'previously observed before snapshot';
        const mismatch = history === 'different snapshot ciphertext';

        if (history === 'events' || observedBeforeSnapshot) {
          await storage.commit(stream, pin, next, [event]);
        }

        if (history !== 'events') {
          let snapshotEnvelope = envelope;
          let snapshotPin = next;

          if (mismatch || observedBeforeSnapshot) {
            const snapshotContext = observedBeforeSnapshot
              ? { ...context, revision: context.revision + 1, previousCheckpoint: checkpoint }
              : context;
            const different = await cipher.seal(
              key,
              snapshotContext,
              new TextEncoder().encode('Synthetic different write'),
            );
            const cursor = observedBeforeSnapshot ? 2 : 1;
            const snapshotCheckpoint = await digest(
              contracts.syncCheckpointMessage(cursor, snapshotContext.previousCheckpoint, different),
            );

            snapshotEnvelope = different;
            snapshotPin = { ...pin, cursor, checkpoint: snapshotCheckpoint };
          }

          await storage.commit(stream, observedBeforeSnapshot ? next : pin, snapshotPin, [], {
            units: [
              {
                objectId: context.objectId,
                revision: snapshotEnvelope.context.revision,
                generation: context.key.generation,
                envelope: snapshotEnvelope,
              },
            ],
            signal: new AbortController().signal,
          });
        }

        const observed = await read(stream);
        const association = await read(associationKey);

        const acknowledged = await storage.acknowledged(stream, operationId).then(
          () => true,
          (error: { code: string }) => error.code,
        );

        const afterAck = await read(associationKey);

        return {
          writes: [queued, claimed, observed],
          storedDraft,
          draft,
          association,
          operationId,
          localDraftId,
          afterAck,
          acknowledged,
        };
      } finally {
        database.close();
        storage.close();
      }
    }, fixture);

    const storedOutbox = z.strictObject({
      version: z.literal(2),
      value: syncPendingWriteSchema,
      seen: z.boolean(),
      draft: z.boolean().optional(),
      needsRebase: z.literal(true).optional(),
      observed: z.number().int().min(0).max(maxSyncBatchWrites).optional(),
    });
    const previousDraft = z.union([dataEnvelopeSchema, z.array(dataEnvelopeSchema).min(1)]);

    const mismatch = source === 'different snapshot ciphertext';

    expect(rows.writes.map((row) => storedOutbox.parse(row))).toMatchObject([
      { seen: false, draft: draftEditable },
      { seen: false, draft: false },
      mismatch ? { seen: false, needsRebase: true, draft: false } : { seen: true, draft: false },
    ]);
    expect(previousDraft.parse(rows.storedDraft)).toEqual(rows.draft);
    expect(rows.association).toEqual({ operationId: rows.operationId, draftId: rows.localDraftId });
    expect(rows.acknowledged).toBe(mismatch ? 'corrupt' : true);
    expect(rows.afterAck).toEqual(mismatch ? rows.association : undefined);
  } finally {
    await page.close();
  }
});

it('atomically discards the pending write and only its matching local draft', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const states = await page.evaluate(async ({ context }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const stream = 'synthetic-discard';
      const draftKey = 'synthetic-draft';
      const head = { cursor: 0, checkpoint: null };
      const pin = { ...head, epoch: 1, generation: 1 };
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const seal = (text: string) => cipher.seal(key, context, new TextEncoder().encode(text));
      const { signal } = new AbortController();
      const current = () => signal.throwIfAborted();
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(`visomi-sync:${owner}`, 1);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const readAssociation = () =>
        new Promise<unknown>((resolve, reject) => {
          const request = database.transaction('outbox').objectStore('outbox').get(['local-draft', stream]);

          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });

      try {
        const original = await seal('Synthetic draft');
        const newer = await seal('Edited synthetic draft');
        const draft = { key: draftKey, id: crypto.randomUUID(), envelope: original };
        const operationId = contracts.createOperationId(crypto);
        const write = contracts.syncBatchSchema.parse({
          protocol: 2,
          operationId,
          head,
          writes: [{ expectedRevision: 0, envelope: original }],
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
        const enqueue = () => storage.enqueue(stream, write, pin, { localDraftId: draft.id });
        const discard = (candidate = draft, authorize = current) =>
          storage.resolve(stream, operationId, null, false, { ...candidate, current: authorize });
        const read = async () => {
          const pending = await storage.pending(stream);
          const local = await storage.localDraft(draftKey);

          const draftNonce = Array.isArray(local) ? undefined : local?.nonce;

          return { pending: Boolean(pending), draft: draftNonce };
        };

        await storage.saveLocalDraft(draftKey, undefined, original, current, stream);

        await enqueue();

        let checks = 0;

        try {
          await discard(draft, () => {
            if (++checks === 2) {
              throw new contracts.VaultError('stale-operation');
            }
          });
        } catch (error) {
          if (!(error instanceof contracts.VaultError) || error.code !== 'stale-operation') {
            throw error;
          }
        }

        const afterAbort = await read();
        const abortedAssociation = await readAssociation();

        await discard();

        const afterDiscard = await read();
        const discardedAssociation = await readAssociation();

        await storage.saveLocalDraft(draftKey, undefined, newer, current, stream);

        await enqueue();

        await discard({ ...draft, id: crypto.randomUUID(), envelope: newer });

        const afterEdit = await read();

        await enqueue();

        await discard();

        const afterStaleRead = await read();
        const nextId = contracts.createOperationId(crypto);
        const replacement = {
          ...write,
          operationId: nextId,
          authorization: { ...write.authorization, operationId: nextId },
        };

        await enqueue();

        await storage.resolve(stream, operationId, replacement);

        const resolvedAssociation = await readAssociation();

        await storage.resolve(stream, nextId, null);

        await storage.saveLocalDraft(draftKey, newer, original, current, stream);

        await enqueue();

        // Simulate a replacement by another tab that has no association with this draft.
        await new Promise<void>((resolve, reject) => {
          const transaction = database.transaction('outbox', 'readwrite');

          transaction.oncomplete = () => resolve();
          transaction.onabort = () => reject(transaction.error);
          transaction.objectStore('outbox').put({ version: 2, value: replacement, seen: false }, stream);
        });

        const hadAssociation = await storage.resolve(stream, nextId, null, false, { ...draft, current });
        const afterOtherTab = await read();
        const staleAssociation = await readAssociation();

        const { target: _target, ...unbound } = write.authorization;
        const rejects = [];

        for (const row of [
          { value: write, seen: false },
          { value: { ...write, authorization: unbound }, seen: false },
          { version: 2, value: { ...write, authorization: unbound }, seen: false },
        ]) {
          await new Promise<void>((resolve, reject) => {
            const transaction = database.transaction('outbox', 'readwrite');

            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
            transaction.objectStore('outbox').put(row, stream);
          });

          const claim = await storage.claimPending(stream).then(
            () => 'claimed',
            (error: { code: string }) => error.code,
          );

          rejects.push(claim);
        }

        return {
          afterAbort,
          abortedAssociation,
          afterDiscard,
          discardedAssociation,
          afterEdit,
          afterStaleRead,
          resolvedAssociation,
          hadAssociation,
          afterOtherTab,
          staleAssociation,
          rejects,
          original: original.nonce,
          newer: newer.nonce,
        };
      } finally {
        database.close();
        storage.close();
      }
    }, vector.data);

    expect(states.afterAbort).toEqual({ pending: true, draft: states.original });
    expect(states.abortedAssociation).toBeDefined();
    expect(states.afterDiscard).toEqual({ pending: false, draft: undefined });
    expect(states.discardedAssociation).toBeUndefined();
    expect(states.afterEdit).toEqual({ pending: false, draft: states.newer });
    expect(states.afterStaleRead).toEqual({ pending: false, draft: states.newer });
    expect(states.resolvedAssociation).toBeUndefined();
    expect(states.hadAssociation).toBe(false);
    expect(states.afterOtherTab).toEqual({ pending: false, draft: states.original });
    expect(states.staleAssociation).toBeUndefined();
    expect(states.rejects).toEqual(['corrupt', 'corrupt', 'corrupt']);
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
      let pushes = 0;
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
              pushes++;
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

      const afterRestart = replica(reopened);

      await afterRestart.flush();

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
        pushes,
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
      pushes: 2,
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
