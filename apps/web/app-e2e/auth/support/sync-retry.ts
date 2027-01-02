import type { Page, Route } from '@playwright/test';
import { syncPushReceiptSchema, syncPushRequestSchema, type SyncHead } from '@visomi-stack/shared-db';

import { expect } from './fixtures';
import { keptChangeNotice } from './kept-change';
import { vaultSync } from './ledger';

export async function encryptedLedger(page: Page, databasePrefix = 'visomi-') {
  return page.evaluate(async (prefix) => {
    const rows = [];
    const databases = await indexedDB.databases();

    for (const { name } of databases) {
      if (!name?.startsWith(prefix)) {
        continue;
      }

      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

      try {
        for (const store of [...database.objectStoreNames]) {
          const transaction = database.transaction(store);
          const table = transaction.objectStore(store);
          const keys = table.getAllKeys();
          const values = table.getAll();

          const contents = await new Promise<{ keys: IDBValidKey[]; values: unknown[] }>((resolve, reject) => {
            transaction.oncomplete = () => resolve({ keys: keys.result, values: values.result });
            transaction.onabort = () => reject(transaction.error);
          });

          rows.push({ store, ...contents });
        }
      } finally {
        database.close();
      }
    }

    return rows;
  }, databasePrefix);
}

export async function verifyPushRetry(page: Page, save: () => Promise<void>) {
  const pushes: string[] = [];
  let committed: SyncHead | undefined;
  const path = '**/sync/push';

  const intercept = async (route: Route) => {
    const body = route.request().postData()!;

    pushes.push(body);

    if (pushes.length === 1) {
      // Drop the request before publication.
      return route.abort('failed');
    }

    expect(body === pushes[0]).toBe(true);

    const response = await route.fetch();

    expect(response.ok()).toBe(true);

    const data = await response.json();
    const receipt = syncPushReceiptSchema.parse(data);

    if (pushes.length === 2) {
      const { head, writes } = syncPushRequestSchema.parse(JSON.parse(body));

      expect(receipt.cursor).toBe(head.cursor + writes.length);
      committed = receipt;

      // The server accepted the same operation, but the browser missed the receipt.
      return route.abort('failed');
    }

    expect(receipt).toEqual(committed);

    return route.fulfill({ response });
  };

  await page.route(path, intercept);

  try {
    await save();

    await expect.poll(() => pushes.length, { timeout: 15_000 }).toBe(3);

    await expect(vaultSync(page)).toHaveText('Your data is synced', { timeout: 15_000 });

    const stored = await encryptedLedger(page);

    expect(stored.flatMap(({ store, values }) => (store === 'outbox' ? values : []))).toEqual([]);

    await expect(keptChangeNotice(page)).toHaveCount(0);
  } finally {
    await page.unroute(path, intercept);
  }
}
