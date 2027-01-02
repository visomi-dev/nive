import { expect, it } from 'vitest';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

it('keeps restored counters closed until an authenticated writer supplies a floor', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ wrapped }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const context = wrapped.context;
      const id = contracts.keyDomainId(context.ownerId, context.key);
      const cipher = new api.WebCryptoCipher(crypto);
      const storage = await api.IndexedDbVaultStorage.open(indexedDB, crypto.randomUUID());
      const envelope = await cipher.wrap(new Uint8Array(32).fill(5), new Uint8Array(32).fill(4), context);
      const usage = new api.ReplicaMemory('restored-counter').encryptionUsage(id);
      const put = IDBObjectStore.prototype.put;
      let full = true;
      let used = 0;
      const writer = () => ({ minimum: used, reserved: (count: number) => (used = count) });

      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (full && this.name === 'keys') {
          throw new DOMException('', 'QuotaExceededError');
        }

        return put.apply(this, args);
      };

      try {
        await storage.putKey(id, envelope);

        // Enter quota mode before the browser restores a key row whose count is unknown.
        await storage.reserveEncryption(id, 10, undefined, usage);

        await storage.deleteKey(id);

        full = false;

        await storage.restore({ id, envelope }, []);

        full = true;

        const withoutWriter = await storage.reserveEncryption(id, 10, undefined, usage).then(
          () => 'reserved',
          (error: { code: string }) => error.code,
        );

        const beforeReconcile = await storage.reserveEncryption(id, 10, writer(), usage).then(
          () => 'reserved',
          (error: { code: string }) => error.code,
        );

        const floor = await storage.reconcileEncryption(id, 7, usage);

        used = floor;

        await storage.reserveEncryption(id, 10, writer(), usage);

        const retained = await storage.reconcileEncryption(id, 2, usage);

        full = false;

        const returned = await storage.reconcileEncryption(id, 2, usage);

        return { withoutWriter, beforeReconcile, used, retained, returned };
      } finally {
        IDBObjectStore.prototype.put = put;
        storage.close();
      }
    }, vector);

    expect(result).toEqual({
      withoutWriter: 'quota',
      beforeReconcile: 'writer-sync-required',
      used: 8,
      retained: 8,
      returned: 8,
    });
  } finally {
    await page.close();
  }
});

it('reports a completed memory write even if disk restoration fails for another reason', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async () => {
      const { api } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const disk = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const scope = 'synthetic-scope';
      const memory = new api.ReplicaMemory(scope);
      const put = IDBObjectStore.prototype.put;
      const errors = ['QuotaExceededError', 'InvalidStateError', 'InvalidStateError'];

      storage.useMemory(memory);

      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        const error = this.name === 'pins' && errors.shift();

        if (error) {
          throw new DOMException('', error);
        }

        return put.apply(this, args);
      };

      try {
        await storage.advanceControl(scope, { epoch: 3, generation: 2 });

        const held = memory.active;
        const memoryPin = await storage.pin(scope);
        const diskPin = await disk.pin(scope);
        const diskFailure = await storage.advanceControl('disk-only', { epoch: 2, generation: 1 }).then(
          () => 'written',
          (error: { code: string }) => error.code,
        );

        await storage.advanceControl(scope, { epoch: 3, generation: 2 });

        const restored = !memory.active;
        const finalPin = await disk.pin(scope);

        return { held, memoryPin, diskPin, diskFailure, restored, finalPin };
      } finally {
        IDBObjectStore.prototype.put = put;
        storage.close();
        disk.close();
      }
    });

    expect(result).toMatchObject({
      held: true,
      memoryPin: { generation: 2, epoch: 3 },
      diskPin: { generation: 1, epoch: 1 },
      diskFailure: 'unavailable',
      restored: true,
      finalPin: { generation: 2, epoch: 3 },
    });
  } finally {
    await page.close();
  }
});

it('aborts a disk restore when the page loses access to the memory replica', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async () => {
      const { api } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const disk = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const memory = new api.ReplicaMemory('synthetic-scope');
      const put = IDBObjectStore.prototype.put;
      let full = true;

      storage.useMemory(memory);

      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (this.name === 'pins') {
          if (full) {
            throw new DOMException('', 'QuotaExceededError');
          }

          memory.dispose();
        }

        return put.apply(this, args);
      };

      try {
        await storage.advanceControl(memory.id, { epoch: 2, generation: 1 });

        full = false;
        const failure = await storage.advanceControl(memory.id, { epoch: 3, generation: 1 }).then(
          () => 'written',
          (error: { code: string }) => error.code,
        );
        const diskPin = await disk.pin(memory.id);

        return { failure, diskEpoch: diskPin.epoch, cancelled: memory.cancellation.aborted, active: memory.active };
      } finally {
        IDBObjectStore.prototype.put = put;
        storage.close();
        disk.close();
      }
    });

    expect(result).toEqual({ failure: 'stale-operation', diskEpoch: 1, cancelled: true, active: false });
  } finally {
    await page.close();
  }
});

it('preserves both edits when a memory tab and a disk tab write to the same replica', async () => {
  const browserContext = await browser.newContext();

  try {
    const first = await browserContext.newPage();
    const second = await browserContext.newPage();

    await Promise.all([prepare(first), prepare(second)]);

    const seeded = await first.evaluate(async ({ data }) => {
      const view = globalThis as FixtureWindow;
      const { api, contracts } = view.fixtureModules;
      const name = crypto.randomUUID();
      const id = 'synthetic-two-tab-scope';
      const restore = await api.IndexedDbReplicaStorage.open(indexedDB, name);
      const memory = new api.ReplicaMemory(id);
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const envelope = await cipher.seal(key, data.context, new TextEncoder().encode('First tab'));
      const other = await cipher.seal(key, data.context, new TextEncoder().encode('Second tab'));
      const pending = (unit: typeof envelope) => {
        const operationId = contracts.createOperationId(crypto);

        return contracts.syncBatchSchema.parse({
          protocol: 2,
          operationId,
          head: { cursor: 0, checkpoint: null },
          writes: [{ expectedRevision: 0, envelope: unit }],
          authorization: {
            key: data.context.key,
            target: data.context.target,
            deviceId: crypto.randomUUID(),
            operationId,
            epoch: 1,
            action: 'sync',
            bodyHash: api.encodeBytes(new Uint8Array(32)),
            signature: api.encodeBytes(new Uint8Array(64)),
          },
        });
      };
      const local = pending(envelope);
      const peer = pending(other);
      const put = IDBObjectStore.prototype.put;

      restore.useMemory(memory);
      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (this.name === 'outbox') {
          throw new DOMException('', 'QuotaExceededError');
        }

        return put.apply(this, args);
      };

      try {
        await restore.enqueue(id, local);
      } finally {
        IDBObjectStore.prototype.put = put;
      }

      // Keep the same document's replica across the other tab's transaction.
      Object.assign(view, {
        inspectTwoTabWrite: async (event: {
          cursor: number;
          checkpoint: string;
          previousCheckpoint: null;
          envelope: typeof envelope;
        }) => {
          const before = await restore.pin(id);
          const after = { ...before, cursor: event.cursor, checkpoint: event.checkpoint };

          await restore.commit(id, before, after, [event]);

          const held = await restore.pending(id);
          const pin = await restore.pin(id);

          restore.close();

          return { held: held?.operationId, cursor: pin.cursor, inMemory: memory.active };
        },
      });

      return { name, id, localId: local.operationId, peer };
    }, vector);

    const event = await second.evaluate(async ({ name, id, peer }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, name);
      const pin = await storage.pin(id);
      const { envelope } = peer.writes[0];
      const digest = api.webCryptoDigest(crypto);
      const checkpoint = await digest(contracts.syncCheckpointMessage(1, null, envelope));
      const accepted = { cursor: 1, checkpoint, previousCheckpoint: null, envelope };

      try {
        await storage.enqueue(id, peer, pin);

        await storage.commit(id, pin, { ...pin, cursor: 1, checkpoint }, [accepted]);

        return accepted;
      } finally {
        storage.close();
      }
    }, seeded);

    type Inspector = {
      inspectTwoTabWrite: (value: typeof event) => Promise<{ held?: string; cursor: number; inMemory: boolean }>;
    };
    const firstTab = await first.evaluate(
      (value) => (globalThis as unknown as Inspector).inspectTwoTabWrite(value),
      event,
    );
    const secondTab = await second.evaluate(async ({ name, id }) => {
      const { api } = (globalThis as FixtureWindow).fixtureModules;
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, name);

      try {
        const pending = await storage.pending(id);
        const pin = await storage.pin(id);

        return { held: pending?.operationId, cursor: pin.cursor };
      } finally {
        storage.close();
      }
    }, seeded);

    expect(firstTab).toEqual({ held: seeded.localId, cursor: 1, inMemory: true });
    expect(secondTab).toEqual({ held: seeded.peer.operationId, cursor: 1 });
  } finally {
    await browserContext.close();
  }
});
