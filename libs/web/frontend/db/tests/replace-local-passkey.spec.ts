import { expect, it } from 'vitest';

import { browser, prepare, vector, type FixtureWindow } from './support/browser';

it.each([true, false])('replaces both vault wrappers atomically (PIN primary: %s)', async (usePrimaryPin) => {
  const page = await browser.newPage();

  try {
    await prepare(page);

    const result = await page.evaluate(
      async ({ pinPrimary, context }) => {
        const { api, contracts } = (globalThis as FixtureWindow).fixtureModules;
        const cipher = new api.WebCryptoCipher(crypto);
        const storage = await api.IndexedDbVaultStorage.open(indexedDB, crypto.randomUUID(), { localPasskeys: true });
        const passkey = { ...context, method: 'passkey-prf' as const, methodId: 'AQ', use: 'personal' as const };
        const pin = { ...context, method: api.pinMethod, methodId: api.createPinMethodId(crypto), use: undefined };
        const replacement = { ...passkey, methodId: 'Ag' };
        const resourceBytes = new Uint8Array(32).fill(12);
        const custodyBytes = new Uint8Array(32).fill(24);
        const pinSecret = new Uint8Array(32).fill(31);
        const oldSecret = new Uint8Array(32).fill(32);
        const newSecret = new Uint8Array(32).fill(33);
        const signal = new AbortController().signal;
        const wrap = async (binding: typeof passkey | typeof pin, secret: Uint8Array) => {
          const resource = await cipher.wrap(secret, resourceBytes, binding);
          const custody = await cipher.wrap(secret, custodyBytes, api.deviceCustodyContext(binding));

          return { resource, custody };
        };
        const pinned = await wrap(pin, pinSecret);
        const pair = (key: typeof pinned) => ({
          resource: pinPrimary
            ? { primary: pinned.resource, alternate: key.resource }
            : { primary: key.resource, alternate: pinned.resource },
          custody: pinPrimary
            ? { primary: pinned.custody, alternate: key.custody }
            : { primary: key.custody, alternate: pinned.custody },
        });
        const old = await wrap(passkey, oldSecret);
        const candidate = await wrap(replacement, newSecret);
        const previous = pair(old);
        const next = pair(candidate);
        const originalBinding = previous.resource.primary.context;
        const replacementPrimary = next.resource.primary.context;
        const id = contracts.keyDomainId(originalBinding.ownerId, originalBinding.key);
        const custodyId = contracts.keyDomainId(originalBinding.ownerId, api.deviceCustodyContext(originalBinding).key);
        const budgets = () =>
          Promise.all([storage.reconcileEncryption(id, 0), storage.reconcileEncryption(custodyId, 0)]);
        const opens = async (target: typeof previous, passkeySecret: Uint8Array) => {
          const keys = await Promise.all([storage.getKey(id), storage.getKey(custodyId)]);
          const entries = [target.resource, target.custody];

          if (entries.some(({ primary }, index) => !(JSON.stringify(primary) === JSON.stringify(keys[index])))) {
            return false;
          }

          const comparisons = await Promise.all(
            entries.map(async ({ primary, alternate }, index) => {
              const expected = JSON.stringify(index === 0 ? resourceBytes : custodyBytes);
              const unlockedPin = await cipher.unwrap(
                pinSecret,
                (pinPrimary ? primary : alternate).context,
                pinPrimary ? primary : alternate,
              );
              const unlockedPasskey = await cipher.unwrap(
                passkeySecret,
                (pinPrimary ? alternate : primary).context,
                pinPrimary ? alternate : primary,
              );

              return JSON.stringify(unlockedPin) === expected && JSON.stringify(unlockedPasskey) === expected;
            }),
          );

          return comparisons.every(Boolean);
        };

        try {
          await storage.putKey(id, previous.resource.primary);

          await storage.putKey(custodyId, previous.custody.primary);

          await storage.localPasskeys!.addPair(previous, signal);

          await storage.reconcileEncryption(id, 17);

          await storage.reconcileEncryption(custodyId, 29);

          const stale = await wrap(passkey, oldSecret);
          const conflict = await storage.replaceLocalPasskey(pair(stale), next, signal).then(
            () => 'accepted',
            (error: { code: string }) => error.code,
          );
          const pairAfterConflict = await storage.localPasskeys!.getPair(originalBinding);
          const opensAfterConflict = await opens(previous, oldSecret);
          const abort = new AbortController();
          const put = IDBObjectStore.prototype.put;
          let interruptedWrite: string | undefined;

          IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
            const request = put.apply(this, args);

            request.addEventListener(
              'success',
              () => {
                interruptedWrite = this.name;
                abort.abort();
              },
              { once: true },
            );

            return request;
          };

          const cancelled = await storage
            .replaceLocalPasskey(previous, next, abort.signal)
            .then(
              () => 'accepted',
              (error: { code: string }) => error.code,
            )
            .finally(() => {
              IDBObjectStore.prototype.put = put;
            });
          const pairAfterAbort = await storage.localPasskeys!.getPair(originalBinding);
          const opensAfterAbort = await opens(previous, oldSecret);
          const budgetsAfterAbort = await budgets();

          await storage.replaceLocalPasskey(previous, next, signal);

          const updated = await storage.localPasskeys!.getPair(replacementPrimary);
          const opensNew = await opens(next, newSecret);
          const budgetsAfterSwap = await budgets();

          return {
            conflict,
            cancelled,
            interruptedWrite,
            opensAfterConflict,
            opensAfterAbort,
            budgetsAfterAbort,
            opensNew,
            budgetsAfterSwap,
            previous,
            next,
            pinned,
            updated,
            pairAfterConflict,
            pairAfterAbort,
          };
        } finally {
          storage.close();
        }
      },
      { pinPrimary: usePrimaryPin, context: vector.wrapped.context },
    );

    expect(result).toMatchObject({
      conflict: 'revision-conflict',
      cancelled: 'cancelled',
      interruptedWrite: usePrimaryPin ? 'units' : 'keys',
      opensAfterConflict: true,
      opensAfterAbort: true,
      budgetsAfterAbort: [17, 29],
      opensNew: true,
      budgetsAfterSwap: [17, 29],
    });
    expect(result.pairAfterConflict).toEqual(result.previous);
    expect(result.pairAfterAbort).toEqual(result.previous);
    expect(result.updated).toEqual(result.next);
    const pinPosition = usePrimaryPin ? 'primary' : 'alternate';

    expect(result.updated?.resource[pinPosition]).toEqual(result.pinned.resource);
    expect(result.updated?.custody[pinPosition]).toEqual(result.pinned.custody);
  } finally {
    await page.close();
  }
});
