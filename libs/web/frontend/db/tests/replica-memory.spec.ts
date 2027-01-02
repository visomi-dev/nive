import { expect, it } from 'vitest';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

it('keeps a signed operation through quota, an unanswered push and reopening the connection', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async (fixture) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const scope = 'synthetic-memory-stream';
      const owner = crypto.randomUUID();
      const open = () => api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const disk = await open();
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const context = fixture.data.context;
      const digest = api.webCryptoDigest(crypto);
      const clear = new TextEncoder().encode('Synthetic expense');
      const first = await cipher.seal(key, context, clear);
      const checkpoint = await digest(contracts.syncCheckpointMessage(1, null, first));
      const pin = { cursor: 1, checkpoint, generation: 1, epoch: 1 };
      const initial = await disk.pin(scope);
      const firstEvent = { cursor: 1, checkpoint, previousCheckpoint: null, envelope: first };

      await disk.commit(scope, initial, pin, [firstEvent]);

      const second = await cipher.seal(key, { ...context, revision: 2, previousCheckpoint: checkpoint }, clear);
      const nextCheckpoint = await digest(contracts.syncCheckpointMessage(2, checkpoint, second));
      const next = { ...pin, cursor: 2, checkpoint: nextCheckpoint };
      const secondEvent = { cursor: 2, checkpoint: nextCheckpoint, previousCheckpoint: checkpoint, envelope: second };
      const operationId = contracts.createOperationId(crypto);
      const pending = contracts.syncBatchSchema.parse({
        protocol: 2,
        operationId,
        head: { cursor: 1, checkpoint },
        writes: [{ expectedRevision: 1, envelope: second }],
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
      const notices: boolean[] = [];
      const memory = new api.ReplicaMemory(scope, (notice) => notices.push(notice));
      const put = IDBObjectStore.prototype.put;
      let fail = 'QuotaExceededError';

      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (fail && this.transaction.db.name === `visomi-sync:${owner}`) {
          throw new DOMException('', fail);
        }

        return put.apply(this, args);
      };

      const pushes: string[] = [];
      let newest = next;
      const attach = (store: Awaited<ReturnType<typeof open>>) => {
        store.useMemory(memory);

        return new api.SyncReplica(scope, context.key, context.target, {
          store,
          transport: {
            async push(value) {
              pushes.push(JSON.stringify(value));

              if (pushes.length === 1) {
                throw new Error('Synthetic lost response');
              }
            },
            async pull(head) {
              return {
                protocol: 2,
                generation: 1,
                epoch: 1,
                phase: 'ready',
                head: { cursor: newest.cursor, checkpoint: newest.checkpoint },
                events: head.cursor === 1 && newest.cursor === 2 ? [secondEvent] : [],
                more: false,
              };
            },
          },
          digest,
          authenticate: async (envelope) => {
            const bytes = await cipher.open(key, envelope.context, envelope);

            bytes.fill(0);
          },
        });
      };
      let connection = await open();
      let replica = attach(connection);

      try {
        await replica.enqueue(pending, undefined, undefined, undefined, true);

        const before = await disk.pending(scope);
        const firstFlush = replica.flush(true);
        const lost = await firstFlush.then(
          () => 'ok',
          () => 'transport',
        );

        replica.stop();
        connection.close();

        const reopened = await open();

        connection = reopened;
        replica = attach(connection);

        const retained = await connection.pending(scope);
        const pinned = await connection.pin(scope);

        await replica.flush(true);

        const verified = await connection.pin(scope);
        const staleCommit = connection.commit(scope, pin, next, []);
        const revisionConflict = await staleCommit.then(
          () => 'ok',
          (error: { code: string }) => error.code,
        );
        const fullDisk = await disk.pin(scope);

        newest = pin;
        const rejectedPull = replica.pull(true);
        const rollback = await rejectedPull.then(
          () => 'ok',
          (error: { code: string }) => error.code,
        );

        newest = next;
        fail = '';

        // Another tab may independently verify the same history before local storage returns.
        await disk.commit(scope, pin, next, [secondEvent]);

        await replica.pull(true);

        const restored = !memory.active;

        fail = 'InvalidStateError';
        const otherError = await connection.advanceControl(scope, { epoch: 2, generation: 1 }).then(
          () => 'ok',
          (error: { code: string }) => error.code,
        );
        const pendingAfter = await disk.pending(scope);

        return {
          before: before === undefined,
          lost,
          retained: retained?.operationId === operationId,
          pinned,
          verified,
          fullDisk,
          rollback,
          revisionConflict,
          exactRetry: pushes.length === 2 && pushes[0] === pushes[1],
          restored,
          pendingAfter: pendingAfter === undefined,
          otherError,
          notices: [notices.includes(true), notices.at(-1)],
        };
      } finally {
        IDBObjectStore.prototype.put = put;
        replica.stop();
        connection.close();
        disk.close();
      }
    }, vector);

    expect(result).toMatchObject({
      before: true,
      lost: 'transport',
      retained: true,
      pinned: { cursor: 1 },
      verified: { cursor: 2 },
      fullDisk: { cursor: 1 },
      rollback: 'context-mismatch',
      revisionConflict: 'revision-conflict',
      exactRetry: true,
      restored: true,
      pendingAfter: true,
      otherError: 'unavailable',
      notices: [true, false],
    });
  } finally {
    await page.close();
  }
});

it('retains the stored, accepted and reserved encryption floors and the same limit', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async ({ wrapped }) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const context = wrapped.context;
      const id = contracts.keyDomainId(context.ownerId, context.key);
      const cipher = new api.WebCryptoCipher(crypto);
      const storage = await api.IndexedDbVaultStorage.open(indexedDB, crypto.randomUUID());
      const wrapper = await cipher.wrap(new Uint8Array(32).fill(5), new Uint8Array(32).fill(4), context);
      const usage = new api.ReplicaMemory('synthetic-counter').encryptionUsage(id);
      const put = IDBObjectStore.prototype.put;
      let fail = false;
      let minimum = 0;
      const writer = () => ({ minimum, reserved: (used: number) => (minimum = used) });

      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (fail && this.name === 'keys') {
          throw new DOMException('', 'QuotaExceededError');
        }

        return put.apply(this, args);
      };

      try {
        await storage.putKey(id, wrapper);

        await storage.reconcileEncryption(id, 3);

        fail = true;

        await storage.reserveEncryption(id, 9, writer(), usage);

        const fromStorage = minimum;
        const accepted = await storage.reconcileEncryption(id, 7, usage);

        await storage.reserveEncryption(id, 9, writer(), usage);

        const retained = await storage.reconcileEncryption(id, 4, usage);

        await storage.reserveEncryption(id, 9, writer(), usage);

        const limit = await storage.reserveEncryption(id, 9, writer(), usage).then(
          () => 'ok',
          (error: { code: string }) => error.code,
        );

        fail = false;
        const returned = await storage.reconcileEncryption(id, 0, usage);

        return { fromStorage, accepted, retained, limit, returned, active: usage.inMemory };
      } finally {
        IDBObjectStore.prototype.put = put;
        storage.close();
      }
    }, vector);

    expect(result).toEqual({ fromStorage: 4, accepted: 7, retained: 8, limit: 'quota', returned: 9, active: false });
  } finally {
    await page.close();
  }
});

it('switches on a control pin, membership pin, encrypted unit or offline draft write', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(async (fixture) => {
      const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const storage = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const disk = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(7));
      const context = fixture.data.context;
      const envelope = await cipher.seal(key, context, new TextEncoder().encode('Synthetic offline draft'));
      const digest = api.webCryptoDigest(crypto);
      const checkpoint = await digest(contracts.syncCheckpointMessage(1, null, envelope));
      const event = { cursor: 1, checkpoint, previousCheckpoint: null, envelope };
      const put = IDBObjectStore.prototype.put;
      let rejectedStore = 'pins';

      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        if (this.name === rejectedStore && this.transaction.db.name === `visomi-sync:${owner}`) {
          throw new DOMException('', 'QuotaExceededError');
        }

        return put.apply(this, args);
      };

      try {
        storage.useMemory(new api.ReplicaMemory('control'));

        await storage.advanceControl('control', { generation: 2, epoch: 2 });

        const control = await storage.pin('control');
        const diskControl = await disk.pin('control');
        const membershipPin = { checkpoint, epoch: 2 };

        storage.useMemory(new api.ReplicaMemory('membership'));

        await storage.advanceMembership('membership', undefined, membershipPin);

        const membership = await storage.membershipPin('membership');
        const diskMembership = await disk.membershipPin('membership');
        const initial = await disk.pin('unit');

        rejectedStore = 'units';
        storage.useMemory(new api.ReplicaMemory('unit'));

        await storage.commit('unit', initial, { ...initial, cursor: 1, checkpoint }, [event]);

        const revision = await storage.revision('unit', context.objectId);
        const diskRevision = await disk.revision('unit', context.objectId);
        const draftKey = JSON.stringify(['draft', 'synthetic-device', context.objectId]);
        let pending = false;

        rejectedStore = 'outbox';
        storage.useMemory(new api.ReplicaMemory('draft', (value) => (pending = value)));

        await storage.saveLocalDraft(draftKey, undefined, envelope, () => undefined, 'draft');

        const draft = await storage.localDraft(draftKey);
        const diskDraft = await disk.localDraft(draftKey);
        const retained = pending;

        await storage.saveLocalDraft(draftKey, envelope, undefined, () => undefined, 'draft');

        return {
          control,
          diskControl,
          membership,
          diskMembership,
          revision,
          diskRevision,
          draft: JSON.stringify(draft) === JSON.stringify(envelope),
          diskDraft,
          retained,
          pending,
        };
      } finally {
        IDBObjectStore.prototype.put = put;
        storage.close();
        disk.close();
      }
    }, vector);

    expect(result).toMatchObject({
      control: { epoch: 2, generation: 2 },
      diskControl: { epoch: 1, generation: 1 },
      membership: { epoch: 2 },
      revision: 1,
      diskRevision: 0,
      draft: true,
      retained: true,
      pending: false,
    });
    expect(result.diskMembership).toBeUndefined();
    expect(result.diskDraft).toBeUndefined();
  } finally {
    await page.close();
  }
});
