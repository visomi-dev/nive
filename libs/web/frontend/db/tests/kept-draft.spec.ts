import { expect, it } from 'vitest';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

it('moves a local review copy together with the draft it queues', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ context }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
      const replica = 'synthetic-replica';
      const primaryKey = 'synthetic-draft';
      const reviewKey = 'synthetic-kept-change-v1';
      const head = { cursor: 0, checkpoint: null };
      const pin = { ...head, epoch: 1, generation: 1 };
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const seal = (text: string) => cipher.seal(key, context, new TextEncoder().encode(text));
      const envelope = await seal('Synthetic local draft');
      const oldCopy = await seal('Synthetic review before promotion');
      const newCopy = await seal('Synthetic review of pending write');
      const operationId = contracts.createOperationId(crypto);
      const value = contracts.syncPendingWriteSchema.parse({
        protocol: 2,
        writes: [{ envelope, expectedRevision: 0 }],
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
      const read = async () => {
        const [pending, draft, copy] = await Promise.all([
          storage.pending(replica),
          storage.localDraft(primaryKey),
          storage.localDraft(reviewKey),
        ]);

        return {
          pending: Boolean(pending),
          draft: JSON.stringify(draft) === JSON.stringify(envelope),
          oldCopy: JSON.stringify(copy) === JSON.stringify(oldCopy),
          newCopy: JSON.stringify(copy) === JSON.stringify(newCopy),
        };
      };
      const queue = (current: () => void) =>
        storage.enqueue(replica, value, pin, {
          current,
          localDraft: { key: primaryKey, envelope },
          keptDraft: { key: reviewKey, envelope: newCopy },
        });

      try {
        await storage.saveLocalDraft(primaryKey, undefined, envelope, () => undefined, replica);

        await storage.saveLocalDraft(reviewKey, undefined, oldCopy, () => undefined, replica);

        let checks = 0;

        const rejected = await queue(() => {
          if (++checks === 3) {
            throw new contracts.VaultError('stale-operation');
          }
        }).then(
          () => false,
          (error: unknown) => error instanceof contracts.VaultError && error.code === 'stale-operation',
        );
        const rolledBack = await read();

        await queue(() => undefined);

        const promoted = await read();

        return { rejected, rolledBack, promoted };
      } finally {
        storage.close();
      }
    }, vector.data);

    expect(result).toEqual({
      rejected: true,
      rolledBack: { pending: false, draft: true, oldCopy: true, newCopy: false },
      promoted: { pending: true, draft: false, oldCopy: false, newCopy: true },
    });
  } finally {
    await page.close();
  }
});

it('holds a review copy in memory with its write while the disk is full', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ context }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const disk = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const replica = 'synthetic-replica';
      const primaryKey = JSON.stringify([replica, 'synthetic-device', 'synthetic-ledger']);
      const reviewKey = JSON.stringify([replica, 'synthetic-device', 'synthetic-ledger', 'kept-change-v1']);
      let volatile = false;
      const memory = new api.ReplicaMemory(replica, (pending) => (volatile = pending));
      const head = { cursor: 0, checkpoint: null };
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const seal = (text: string) => cipher.seal(key, context, new TextEncoder().encode(text));
      const envelope = await seal('Synthetic pending write');
      const copy = await seal('Synthetic review copy');
      const updated = await seal('Synthetic updated review copy');
      const operationId = contracts.createOperationId(crypto);
      const value = contracts.syncPendingWriteSchema.parse({
        protocol: 2,
        writes: [{ envelope, expectedRevision: 0 }],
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
      const put = IDBObjectStore.prototype.put;
      let full = true;
      const read = async (source: typeof storage) => {
        const pending = await source.pending(replica);
        const kept = await source.localDraft(reviewKey);

        return {
          pending: Boolean(pending),
          copy: [undefined, copy, updated].findIndex((entry) => JSON.stringify(entry) === JSON.stringify(kept)),
        };
      };

      const state = async () => {
        const held = await read(storage);
        const durable = await read(disk);

        return { memory: held, disk: durable, volatile };
      };

      storage.useMemory(memory);

      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (full && this.name === 'outbox') {
          throw new DOMException('', 'QuotaExceededError');
        }

        return put.apply(this, args);
      };

      try {
        await storage.enqueue(
          replica,
          value,
          { ...head, epoch: 1, generation: 1 },
          { keptDraft: { key: reviewKey, envelope: copy } },
        );

        const queued = await state();

        await storage.saveLocalDraft(reviewKey, copy, updated, () => undefined, { replicaId: replica, operationId });

        // The unresolved write still owns its review copy.
        await storage.removeLocalDrafts(replica, [reviewKey], primaryKey);

        const edited = await state();

        full = false;

        await storage.resolve(replica, operationId, null);

        const orphaned = await state();

        await storage.removeLocalDrafts(replica, [reviewKey], primaryKey);

        const cleared = await state();

        return { queued, edited, orphaned, cleared, active: memory.active };
      } finally {
        IDBObjectStore.prototype.put = put;
        storage.close();
        disk.close();
      }
    }, vector.data);

    const empty = { pending: false, copy: 0 };

    expect(result).toEqual({
      queued: { memory: { pending: true, copy: 1 }, disk: empty, volatile: true },
      edited: { memory: { pending: true, copy: 2 }, disk: empty, volatile: true },
      orphaned: { memory: { pending: false, copy: 2 }, disk: empty, volatile: true },
      cleared: { memory: empty, disk: empty, volatile: false },
      active: false,
    });
  } finally {
    await page.close();
  }
});
