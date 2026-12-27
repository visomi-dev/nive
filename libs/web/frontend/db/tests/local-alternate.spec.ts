import { expect, it } from 'vitest';

import { browser, prepare, vector as loadVector, type FixtureWindow } from './support/browser';

it('opens a passkey vault with a paired PIN without changing its note, encryption budget or identity', async () => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(
      async ({ vector }) => {
        const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
        const name = crypto.randomUUID();
        const primary = {
          ...vector.wrapped.context,
          method: 'passkey-prf' as const,
          use: 'personal' as const,
          methodId: 'AQ',
        };
        const alternate = {
          ...primary,
          method: api.pinMethod,
          use: undefined,
          methodId: api.createPinMethodId(crypto),
        };
        const context = { ...vector.data.context, key: primary.key, target: primary.key.scope };
        const id = contracts.keyDomainId(primary.ownerId, primary.key);
        const custodyId = contracts.keyDomainId(primary.ownerId, api.deviceCustodyContext(primary).key);
        const unitId = contracts.vaultUnitId(primary.ownerId, context);
        const cipher = new api.WebCryptoCipher(crypto);
        const prf = () => ({ secret: async () => new Uint8Array(32).fill(19), cancel: () => undefined });
        const pin = (value = '048261') => new api.PinUnlock(async () => new TextEncoder().encode(value));
        const open = (enabled = true) =>
          api.IndexedDbVaultStorage.open(indexedDB, name, enabled ? { localPasskeys: true } : undefined);
        const storage = await open();
        const vault = new api.BrowserVault(primary.ownerId, storage, prf(), cipher);
        const deviceStore = await open();
        const device = new api.DeviceCustody(deviceStore, primary, prf(), crypto);
        const signal = new AbortController().signal;
        const outcome = (operation: Promise<unknown>) =>
          operation.then(
            () => 'accepted',
            (error: { code?: string }) => error.code,
          );
        const encoder = new TextEncoder();

        await vault.initialize(primary);

        await device.unlock(true);

        const publicKeys = await device.publicKeys();

        await vault.addLocalAlternate(alternate, pin(), signal);

        const unused = await storage.localPasskeys!.getPair(primary);

        if (!unused) {
          throw new Error('Unused setup pair missing');
        }

        await storage.discardUnusedBinding(primary);

        const [discardedKey, survivingCustody] = await Promise.all([storage.getKey(id), storage.getKey(custodyId)]);

        // Restoring the exact envelope must leave the discarded alternate retired.
        await storage.putKey(id, unused.resource.primary);

        const discardedPair = await storage.localPasskeys!.getPair(primary);

        const before = await vault.seal(context, encoder.encode('synthetic paired note'));
        const originals = await Promise.all([storage.getKey(id), storage.getKey(custodyId)]);
        const abort = new AbortController();
        const cancelledSecret = new Uint8Array(32).fill(42);
        const cancelled = await outcome(
          vault.addLocalAlternate(
            alternate,
            {
              secret: async () => {
                abort.abort();

                return cancelledSecret;
              },
              cancel: () => undefined,
            },
            abort.signal,
          ),
        );
        const afterCancel = await storage.localPasskeys!.getPair(primary);
        const competingStore = await open();
        const competing = new api.BrowserVault(primary.ownerId, competingStore, prf(), cipher);

        await competing.unlock(primary);

        const enrolled = await Promise.all([
          outcome(vault.addLocalAlternate(alternate, pin(), signal)),
          outcome(competing.addLocalAlternate(alternate, pin(), signal)),
        ]);

        competing.close();
        const unchangedBudget = await outcome(storage.reserveEncryption(id, 1));
        const after = await Promise.all([storage.getKey(id), storage.getKey(custodyId)]);
        const ciphertext = await storage.getUnit(unitId);
        const unchanged =
          JSON.stringify(after) === JSON.stringify(originals) && JSON.stringify(ciphertext) === JSON.stringify(before);
        const pair = await storage.localPasskeys!.getPair(primary);

        if (!pair) {
          throw new Error('Complete paired wrappers are missing');
        }

        const rowId = `local-pin:${id}`;
        const resource = { id: rowId, passkey: pair.resource.primary, pin: pair.resource.alternate };
        const custody = { passkey: pair.custody.primary, pin: pair.custody.alternate };
        const native = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(`visomi-vault:${name}`);

          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const write = (row: object) =>
          new Promise<void>((resolve, reject) => {
            const transaction = native.transaction('units', 'readwrite');

            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
            transaction.objectStore('units').put(row);
          });
        let incomplete;
        let tampered;

        try {
          await write(resource);

          const partial = await storage.localPasskeys!.getPair(primary);

          incomplete = partial;

          await write({
            ...resource,
            custody: { ...custody, passkey: { ...custody.passkey, nonce: resource.passkey.nonce } },
          });

          const altered = await storage.localPasskeys!.getPair(primary);

          tampered = altered;

          await write({ ...resource, custody });
        } finally {
          native.close();
        }

        const foreign = await outcome(
          storage.localPasskeys!.addPair(
            {
              ...pair,
              custody: {
                ...pair.custody,
                primary: {
                  ...pair.custody.primary,
                  context: {
                    ...pair.custody.primary.context,
                    ownerId: crypto.randomUUID(),
                  },
                },
              },
            },
            signal,
          ),
        );

        device.close();
        vault.close();

        const freshStore = await open();
        const fresh = new api.BrowserVault(primary.ownerId, freshStore, prf(), cipher);
        const freshDeviceStore = await open();
        const freshDevice = new api.DeviceCustody(freshDeviceStore, primary, prf(), crypto);
        const entry = pair.resource.alternate.context;
        const wrongPin = pin('999999');
        const wrong = await outcome(fresh.unlockLocalAlternate(primary, entry, wrongPin));

        wrongPin.cancel();
        const alternatePin = pin();

        await fresh.unlockLocalAlternate(primary, entry, alternatePin);

        await freshDevice.unlock(false, undefined, { primary, binding: entry, unlock: alternatePin });

        alternatePin.cancel();
        const alternateBytes = await fresh.open(context);
        const alternateNote = new TextDecoder().decode(alternateBytes);

        alternateBytes.fill(0);
        const alternateKeys = await freshDevice.publicKeys();

        await fresh.encrypt(context, encoder.encode('a new encrypted revision'));

        const usedSameBudget = await outcome(freshStore.reserveEncryption(id, 2));
        const next = { ...primary, key: { ...primary.key, generation: primary.key.generation + 1 } };
        const supplied = crypto.getRandomValues(new Uint8Array(32));
        const blocked = await outcome(fresh.advanceGeneration(next, supplied, true));

        await fresh.unlock(primary);

        await freshDevice.unlock();

        const primaryBytes = await fresh.open(context);
        const primaryNote = new TextDecoder().decode(primaryBytes);

        primaryBytes.fill(0);
        const primaryKeys = await freshDevice.publicKeys();

        const legacy = await open(false);

        await legacy.deleteKey(custodyId);

        await legacy.putKey(custodyId, pair.custody.primary, true);

        legacy.close();

        const linkedDeletion = await freshStore.localPasskeys!.getPair(primary);

        await freshStore.localPasskeys!.addPair(pair, signal);

        await fresh.advanceGeneration(next, supplied, true);

        supplied.fill(0);
        const retired = await freshStore.localPasskeys!.getPair(primary);
        const nextPair = await freshStore.localPasskeys!.getPair(next);
        const stale = await outcome(freshStore.localPasskeys!.addPair(pair, signal));
        const history = await freshStore.getKey(id);
        const historyKept = JSON.stringify(history) === JSON.stringify(originals[0]);
        const custodyAfterRotation = await freshStore.getKey(custodyId);

        await freshStore.deleteWorkspace(next);

        const nextId = contracts.keyDomainId(primary.ownerId, next.key);
        const retained = await Promise.all([
          freshStore.getKey(id),
          freshStore.getKey(custodyId),
          freshStore.getKey(nextId),
        ]);
        const workspaceForgotten = retained.every((key) => key === undefined);

        fresh.close();
        freshDevice.close();

        return {
          alternateNote,
          primaryNote,
          cancelled,
          emptyAfterCancel: afterCancel === undefined,
          wiped: cancelledSecret.every((byte) => byte === 0),
          enrolled: enrolled.sort(),
          foreign,
          unchanged,
          unchangedBudget,
          usedSameBudget,
          wrong,
          blocked,
          oldGone: retired === undefined,
          nextEmpty: nextPair === undefined,
          stale,
          historyKept,
          exactDiscard:
            !discardedKey &&
            !discardedPair &&
            JSON.stringify(survivingCustody) === JSON.stringify(unused.custody.primary),
          custodyKept: JSON.stringify(custodyAfterRotation) === JSON.stringify(pair.custody.primary),
          workspaceForgotten,
          pairsRejected: [incomplete, tampered, linkedDeletion].every((value) => value === undefined),
          identityKept: [alternateKeys, primaryKeys].every(
            (keys) => JSON.stringify(keys) === JSON.stringify(publicKeys),
          ),
        };
      },
      { vector: loadVector },
    );

    expect(result).toEqual({
      alternateNote: 'synthetic paired note',
      primaryNote: 'synthetic paired note',
      cancelled: 'cancelled',
      emptyAfterCancel: true,
      wiped: true,
      enrolled: ['accepted', 'revision-conflict'],
      foreign: 'corrupt',
      unchanged: true,
      unchangedBudget: 'quota',
      usedSameBudget: 'quota',
      wrong: 'pin-retry',
      blocked: 'primary-required',
      oldGone: true,
      nextEmpty: true,
      stale: 'revision-conflict',
      historyKept: true,
      exactDiscard: true,
      custodyKept: true,
      workspaceForgotten: true,
      identityKept: true,
      pairsRejected: true,
    });
  } finally {
    await page.close();
  }
}, 60_000);
