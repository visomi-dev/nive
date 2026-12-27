import { expect, it } from 'vitest';
import type { SyncEvent, SyncHead } from '@visomi-stack/shared-db';

import { browser, prepare, vector as loadVector, type FixtureWindow } from './support/browser';

it('reconciles restored writer state before sealing or enqueueing and preserves the reservation floor', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(
      async ({ vector }) => {
        const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
        const { context } = vector.data;
        const binding = vector.wrapped.context;
        const name = crypto.randomUUID();
        const store = await api.IndexedDbReplicaStorage.open(indexedDB, name);
        const custody = await api.IndexedDbVaultStorage.open(indexedDB, name);
        const vault = new api.BrowserVault(
          binding.ownerId,
          custody,
          { secret: async () => new Uint8Array(32).fill(9), cancel: () => undefined },
          new api.WebCryptoCipher(crypto),
        );
        const clear = new Uint8Array([42]);
        const initial: SyncHead = { cursor: 0, checkpoint: null };
        const remote: { event?: SyncEvent; accepted: number } = { accepted: 2 };
        const replica = new api.SyncReplica('writer', context.key, context.target, {
          store,
          digest: api.webCryptoDigest(crypto),
          reconcileWriter: (count) => vault.writer.reconcile(count, () => undefined),
          authenticate: async (envelope) => {
            const opened = await vault.decrypt(envelope.context, envelope);

            opened.fill(0);
          },
          transport: {
            push: async () => undefined,
            pull: async ({ cursor }) => ({
              protocol: 2,
              epoch: 1,
              generation: 1,
              phase: 'ready',
              head: remote.event ? { cursor: 1, checkpoint: remote.event.checkpoint } : initial,
              events: remote.event && cursor === 0 ? [remote.event] : [],
              more: false,
              writerAccepted: remote.accepted,
            }),
          },
        });
        const failure = (operation: Promise<unknown>) =>
          operation.then(
            () => 'allowed',
            (error: { code: string }) => error.code,
          );

        await vault.initialize(binding);

        const keyId = contracts.keyDomainId(binding.ownerId, binding.key);
        const wrapped = await custody.getKey(keyId);

        if (!wrapped) {
          throw new Error('Missing synthetic key wrapper');
        }

        await custody.deleteKey(keyId);

        await custody.restore({ id: keyId, envelope: wrapped }, []);

        const discardRestoredKey = await failure(custody.discardUnusedBinding(binding));

        await vault.unlock(binding);

        vault.writer.begin(binding);

        const beforeSync = await failure(vault.encrypt(context, clear));
        const pinBeforeSync = await failure(replica.requireWriter());

        await replica.pull();

        const original = await vault.encrypt(context, clear);
        const checkpoint = await api.webCryptoDigest(crypto)(contracts.syncCheckpointMessage(1, null, original));

        remote.event = { cursor: 1, checkpoint, previousCheckpoint: null, envelope: original };
        remote.accepted++;

        await replica.pull();

        // A restore while this page is open leaves its volatile lower bound intact.
        const request = indexedDB.open(`visomi-vault:${name}`);
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const rollback = database.transaction('keys', 'readwrite');

        rollback.objectStore('keys').put({ id: keyId, envelope: wrapped, used: 1 });

        await new Promise<void>((resolve, reject) => {
          rollback.oncomplete = () => resolve();
          rollback.onerror = () => reject(rollback.error);
        });

        database.close();

        const next = { ...context, revision: 2, previousCheckpoint: checkpoint };
        const afterRollback = await failure(vault.encrypt(next, clear));
        const decrypted = await vault.decrypt(context, original);
        const readable = decrypted[0];

        decrypted.fill(0);

        await replica.pull();

        const replacement = await vault.encrypt(next, clear);
        const operationId = contracts.createOperationId(crypto);
        const pending = {
          protocol: 2 as const,
          operationId,
          writes: [{ expectedRevision: 1, envelope: replacement }],
          head: { cursor: 1, checkpoint },
          authorization: {
            key: context.key,
            target: context.target,
            deviceId: binding.deviceId,
            epoch: 1,
            action: 'sync' as const,
            bodyHash: api.encodeBytes(new Uint8Array(32)),
            signature: api.encodeBytes(new Uint8Array(64)),
            operationId,
          },
        };

        replica.stop();
        const queueBeforeSync = await failure(replica.enqueue(pending));

        await replica.pull();

        await replica.enqueue(pending);

        const saved = await store.pending('writer');
        const queued = saved?.operationId === operationId;
        const reservationLimitReached = await failure(custody.reserveEncryption(keyId, 4));

        store.close();
        vault.close();

        return {
          discardRestoredKey,
          beforeSync,
          pinBeforeSync,
          afterRollback,
          readable,
          queueBeforeSync,
          queued,
          reservationLimitReached,
        };
      },
      { vector: loadVector },
    );

    expect(result).toEqual({
      discardRestoredKey: 'revision-conflict',
      beforeSync: 'writer-sync-required',
      pinBeforeSync: 'writer-sync-required',
      afterRollback: 'writer-sync-required',
      readable: 42,
      queueBeforeSync: 'writer-sync-required',
      queued: true,
      reservationLimitReached: 'quota',
    });
  } finally {
    await page.close();
  }
});
