import { expect, it } from 'vitest';

import { storageError } from '../src/lib/db/database';

import { browser, prepare, vector as loadVector, type FixtureWindow } from './support/browser';

it('preserves the native quota name through a transaction abort', () => {
  const quota = new DOMException('Synthetic diagnostic', 'QuotaExceededError');

  expect(storageError(quota)).toMatchObject({ name: 'QuotaExceededError', code: 'quota', message: 'quota' });
  expect(storageError({ name: 'AbortError', inner: quota })).toMatchObject({
    name: 'QuotaExceededError',
    code: 'quota',
    message: 'quota',
  });
  expect(storageError({ name: 'AbortError', inner: new DOMException('', 'InvalidStateError') })).toMatchObject({
    name: 'VaultError',
    code: 'unavailable',
  });
});

it('opens native version-one ciphertext databases without upgrading or resetting pins, outboxes or encryption budgets', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(
      async ({ vector }) => {
        const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
        const owner = vector.wrapped.context.ownerId;
        const cipher = new api.WebCryptoCipher(crypto);
        const wrapped = await cipher.wrap(
          new Uint8Array(32).fill(2),
          new Uint8Array(32).fill(3),
          vector.wrapped.context,
        );
        const key = await cipher.importDataKey(new Uint8Array(32).fill(3));
        const envelope = await cipher.seal(
          key,
          vector.data.context,
          new TextEncoder().encode('Synthetic encrypted local state'),
        );
        const keyId = contracts.keyDomainId(owner, wrapped.context.key);
        const unitId = contracts.vaultUnitId(owner, envelope.context);
        const operationId = contracts.createOperationId(crypto);
        const pending = contracts.syncBatchSchema.parse({
          protocol: 2 as const,
          operationId,
          writes: [{ expectedRevision: 0, envelope }],
          head: { cursor: 0, checkpoint: null },
          authorization: {
            key: envelope.context.key,
            target: envelope.context.target,
            deviceId: wrapped.context.deviceId,
            operationId,
            epoch: 1,
            action: 'sync' as const,
            bodyHash: api.encodeBytes(new Uint8Array(32)),
            signature: api.encodeBytes(new Uint8Array(64)),
          },
        });
        const pin = { cursor: 7, checkpoint: api.encodeBytes(new Uint8Array(32).fill(9)), generation: 3, epoch: 4 };
        const create = (name: string, vault: boolean) =>
          new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name, 1);

            request.onupgradeneeded = () => {
              for (const store of vault ? ['keys', 'units'] : ['pins', 'units', 'outbox']) {
                request.result.createObjectStore(store, vault ? { keyPath: 'id' } : undefined);
              }
            };
            request.onerror = () => reject(request.error);
            request.onsuccess = () => resolve(request.result);
          });
        const nativeVault = await create(`visomi-vault:${owner}`, true);
        const nativeReplica = await create(`visomi-sync:${owner}`, false);

        await new Promise<void>((resolve, reject) => {
          const tx = nativeVault.transaction(['keys', 'units'], 'readwrite');

          tx.objectStore('keys').put({ id: keyId, envelope: wrapped, used: 1_048_575 });
          tx.objectStore('units').put({ id: unitId, envelope });
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });

        await new Promise<void>((resolve, reject) => {
          const tx = nativeReplica.transaction(['pins', 'units', 'outbox'], 'readwrite');

          tx.objectStore('pins').put(pin, 'synthetic-stream');
          tx.objectStore('units').put(envelope, JSON.stringify(['synthetic-stream', envelope.context.objectId]));
          tx.objectStore('outbox').put({ version: api.outboxVersion, value: pending, seen: false }, 'synthetic-stream');
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });

        const vault = await api.IndexedDbVaultStorage.open(indexedDB, owner);
        const second = await api.IndexedDbVaultStorage.open(indexedDB, owner);
        const replica = await api.IndexedDbReplicaStorage.open(indexedDB, owner);
        const [discardUsed] = await Promise.allSettled([vault.discardUnusedBinding(wrapped.context)]);
        const restoredKey = await vault.getCurrentKey(owner, wrapped.context.key);
        const restoredUnit = await vault.getUnit(unitId);
        const restoredPin = await replica.pin('synthetic-stream');
        const restoredPending = await replica.pending('synthetic-stream');
        const restoredReplica = await replica.unit('synthetic-stream', envelope.context.objectId);
        const reservations = await Promise.allSettled([
          vault.reserveEncryption(keyId, 1_048_576),
          second.reserveEncryption(keyId, 1_048_576),
        ]);
        let unverifiedAck = '';

        try {
          await replica.acknowledged('synthetic-stream', operationId);
        } catch (error) {
          unverifiedAck = (error as { code: string }).code;
        }

        const afterAck = await replica.pending('synthetic-stream');
        const versions = [nativeVault.version, nativeReplica.version];

        vault.close();
        second.close();
        replica.close();
        nativeVault.close();
        nativeReplica.close();

        return {
          versions,
          discardUsed: discardUsed.status === 'rejected' && discardUsed.reason.code,
          key: restoredKey?.ciphertext === wrapped.ciphertext,
          unit: restoredUnit?.ciphertext === envelope.ciphertext,
          pin: JSON.stringify(restoredPin) === JSON.stringify(pin),
          pending: JSON.stringify(restoredPending) === JSON.stringify(pending),
          replica: restoredReplica?.ciphertext === envelope.ciphertext,
          reservations: reservations
            .map((entry) => (entry.status === 'fulfilled' ? 'committed' : entry.reason.code))
            .sort(),
          unverifiedAck,
          preserved: JSON.stringify(afterAck) === JSON.stringify(pending),
        };
      },
      { vector: loadVector },
    );

    expect(result).toEqual({
      versions: [1, 1],
      discardUsed: 'revision-conflict',
      key: true,
      unit: true,
      pin: true,
      pending: true,
      replica: true,
      reservations: ['committed', 'quota'],
      unverifiedAck: 'corrupt',
      preserved: true,
    });
  } finally {
    await page.close();
  }
}, 60_000);

it.each([1, 2])(
  'rejects incompatible native v%i without changing its schema or contents',
  async (version) => {
    const page = await browser.newPage();

    try {
      await prepare(page);

      const result = await page.evaluate(async (schemaVersion) => {
        const { api } = (globalThis as FixtureWindow).fixtureModules;
        const owner = crypto.randomUUID();
        const name = `visomi-vault:${owner}`;
        const native = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name, schemaVersion);

          request.onupgradeneeded = () =>
            request.result.createObjectStore('keys', { keyPath: 'id' }).put({ id: 'synthetic-retained', marker: true });
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        let code = '';

        try {
          await api.IndexedDbVaultStorage.open(indexedDB, owner);
        } catch (error) {
          code = (error as { code: string }).code;
        }

        const retained = await new Promise<unknown>((resolve, reject) => {
          const request = native.transaction('keys').objectStore('keys').get('synthetic-retained');

          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const snapshot = { code, version: native.version, stores: [...native.objectStoreNames], retained };

        native.close();

        return snapshot;
      }, version);

      expect(result).toEqual({
        code: 'unavailable',
        version,
        stores: ['keys'],
        retained: { id: 'synthetic-retained', marker: true },
      });
    } finally {
      await page.close();
    }
  },
  60_000,
);

it('closes on a version change without account-bearing console output or implicit reopening', async () => {
  const page = await browser.newPage();
  const messages: string[] = [];

  page.on('console', (message) => messages.push(message.text()));

  try {
    await prepare(page);

    const result = await page.evaluate(async () => {
      const { api } = (globalThis as FixtureWindow).fixtureModules;
      const owner = crypto.randomUUID();
      const storage = await api.IndexedDbVaultStorage.open(indexedDB, owner);
      const native = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(`visomi-vault:${owner}`, 2);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      let code = '';

      try {
        await storage.getKey('synthetic-retained');
      } catch (error) {
        code = (error as { code: string }).code;
      }

      native.close();
      storage.close();

      return { owner, code };
    });

    expect(result.code).toBe('unavailable');
    expect(messages.join('\n')).not.toContain(result.owner);
  } finally {
    await page.close();
  }
}, 60_000);

it('keeps one staged bootstrap across connections and keeps its anchor when a legacy request may still commit', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const state = await page.evaluate(async (vector) => {
      const { api } = (globalThis as FixtureWindow).fixtureModules;
      const binding = vector.wrapped.context;
      const devices = new api.WebCryptoDevices(crypto);
      const identity = await devices.createIdentity();
      const keys = await devices.publicKeys(identity);
      const makeAttempt = async () => {
        const proof = await devices.prove(identity, {
          format: 'visomi.device-enrollment',
          version: 1,
          key: binding.key,
          ownerId: binding.ownerId,
          deviceId: binding.deviceId,
          requestId: crypto.randomUUID(),
          challenge: api.encodeBytes(crypto.getRandomValues(new Uint8Array(32))),
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          keys,
        });
        const primary = await devices.signMembership(identity, {
          key: binding.key,
          ownerId: binding.ownerId,
          signer: binding.deviceId,
          previous: null,
          epoch: 1,
          change: { kind: 'bootstrap', memberKind: 'device', proof },
        });

        return { primary, deferred: true };
      };

      const [left, right] = await Promise.all([makeAttempt(), makeAttempt()]);
      const a = await api.IndexedDbReplicaStorage.open(indexedDB, binding.ownerId);
      const b = await api.IndexedDbReplicaStorage.open(indexedDB, binding.ownerId);
      const id = api.replicaId(binding.ownerId, binding.key, binding.key.scope);
      const [first, second] = await Promise.all([a.stageBootstrap(id, left), b.stageBootstrap(id, right)]);

      a.close();
      const staged = await b.bootstrapAttempt(id);

      await b.retireBootstrap(id, first);

      await b.stageBootstrap(id, first.primary.next === left.primary.next ? right : left);

      const preserved = await b.retiredBootstraps(id);

      b.close();

      return {
        same: first.primary.next === second.primary.next,
        staged: staged?.primary.next === first.primary.next,
        preserved: preserved.some(({ checkpoint }) => checkpoint === first.primary.next),
      };
    }, loadVector);

    expect(state).toEqual({ same: true, staged: true, preserved: true });
  } finally {
    await page.close();
  }
});

it('removes only the selected review ciphertext when the source draft is gone', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const retained = await page.evaluate(async ({ context }) => {
      const { api } = (globalThis as FixtureWindow).fixtureModules;
      const replica = await api.IndexedDbReplicaStorage.open(indexedDB, crypto.randomUUID());
      const cipher = new api.WebCryptoCipher(crypto);
      const key = await cipher.importDataKey(new Uint8Array(32).fill(3));
      const envelope = await cipher.seal(key, context, new TextEncoder().encode('Synthetic review'));
      const primary = 'personal-draft';
      const review = 'linked-review';
      const other = 'other-device-review';
      const owner = 'synthetic-replica';

      try {
        await replica.saveLocalDraft(primary, undefined, envelope, () => undefined, owner);

        await replica.saveLocalDraft(review, undefined, envelope, () => undefined, owner);

        await replica.saveLocalDraft(other, undefined, envelope, () => undefined, owner);

        const pending = await replica.pending(owner);
        const claimed = await replica.claimPending(owner);

        await replica.removeLocalDrafts(owner, [review], primary);

        const before = await replica.localDraft(review);

        await replica.saveLocalDraft(primary, envelope, undefined, () => undefined, owner);

        await replica.removeLocalDrafts(owner, [review], primary);

        const after = await replica.localDraft(review);
        const foreign = await replica.localDraft(other);

        return {
          before: Boolean(before),
          after: Boolean(after),
          foreign: Boolean(foreign),
          queued: Boolean(pending ?? claimed),
        };
      } finally {
        replica.close();
      }
    }, loadVector.data);

    expect(retained).toEqual({ before: true, after: false, foreign: true, queued: false });
  } finally {
    await page.close();
  }
});
