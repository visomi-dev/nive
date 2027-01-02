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
