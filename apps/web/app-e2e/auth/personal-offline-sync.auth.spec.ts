import type { Page } from '@playwright/test';
import { dataEnvelopeSchema, syncBatchSchema, syncPushRequestSchema, wrappedKeySchema } from '@visomi-stack/shared-db';

import { expect, signup, test } from './support/fixtures';
import { beginMovement, createLedgerAccount, personalTopic, setupPersonalVault, vaultSync } from './support/ledger';

const account = 'Synthetic offline cash';
const category = 'Synthetic offline books';
const note = 'Synthetic expense recorded offline';
const pin = '048261';
const personalLedgerObjectId = '8d1d93a7-0c32-4cea-9e21-729ba9e87cc1';

async function encryptedLedger(page: Page) {
  return page.evaluate(async () => {
    const rows = [];
    const databases = await indexedDB.databases();

    for (const { name } of databases) {
      if (!name?.startsWith('visomi-')) {
        continue;
      }

      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });

      try {
        for (const store of [...database.objectStoreNames]) {
          const values = await new Promise<unknown[]>((resolve, reject) => {
            const request = database.transaction(store).objectStore(store).getAll();

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });

          rows.push({ store, values });
        }
      } finally {
        database.close();
      }
    }

    return rows;
  });
}

test(
  'saves a budget and expense offline and restores both after backup and reload',
  { tag: ['@personal', '@sync'] },
  async ({ page, context }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, account);

    await expect(page.locator('app-personal-accounts').getByRole('status')).toHaveText('Account added.');

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const budgets = page.locator('app-personal-budgets');
    const movements = page.locator('app-personal-movements');
    const line = budgets
      .getByRole('region', { name: category, exact: true })
      .getByRole('list', { name: 'Budget lines' })
      .getByRole('listitem');
    const expense = movements
      .getByRole('list', { name: 'Movement list' })
      .getByRole('listitem')
      .filter({ hasText: note });
    const showBudget = async () => {
      await personalTopic(page, 'budget');

      await budgets.getByRole('link', { name: new RegExp(category) }).click();
    };
    const pending = async () => {
      const rows = await encryptedLedger(page);
      const entries = rows.flatMap(({ store, values }) => (store === 'outbox' ? values : []));

      expect(entries).toHaveLength(1);

      const draft = dataEnvelopeSchema.parse(entries[0]);

      expect(draft.context.objectId).toBe(personalLedgerObjectId);
      expect(draft.algorithm).toBe('A256GCM');

      const persisted = JSON.stringify(rows);
      const storedKeys = rows.flatMap(({ store, values }) => (store === 'keys' ? values : []));

      for (const plaintext of [note, category, '"157863"', '"87342"', '1578.63', '873.42']) {
        expect(persisted.includes(plaintext)).toBe(false);
      }

      expect(persisted).not.toMatch(/(?:[:[,]\s*)(?:157863|87342)(?=\s*[,}\]])/);
      expect(storedKeys.length).toBeGreaterThan(0);
      expect(
        storedKeys.every((key) => wrappedKeySchema.safeParse((key as { envelope: unknown }).envelope).success),
      ).toBe(true);

      return draft;
    };

    // This suite blocks service workers so it can inspect direct sync requests.
    await personalTopic(page, 'budget');

    await personalTopic(page, 'movements');

    await personalTopic(page, 'accounts');

    await context.setOffline(true);

    try {
      await expect(vaultSync(page)).toHaveText('Your data is offline');

      await personalTopic(page, 'budget');

      await budgets.getByRole('link', { name: 'Create budget' }).click();

      await budgets.getByLabel('Budget account', { exact: true }).selectOption({ label: `${account} (MXN)` });

      await budgets.getByLabel('Budget category', { exact: true }).fill(category);

      await budgets.getByLabel('Planned amount', { exact: true }).fill('1578.63');

      await budgets.getByRole('button', { name: 'Save budget', exact: true }).click();

      await expect(budgets.getByRole('status')).toHaveText('Budget saved.');

      await showBudget();

      await expect(line).toContainText('1,578.63');

      await expect(vaultSync(page)).toHaveText('Waiting for backup');

      const budgetOnly = await pending();

      await beginMovement(page, 'Expense');

      await movements.getByText('Change note, account or date', { exact: true }).click();

      await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

      await movements.getByLabel('Amount', { exact: true }).fill('873.42');

      await movements.getByRole('textbox', { name: 'Category', exact: true }).fill(category);

      await movements.getByLabel('Note', { exact: true }).fill(note);

      await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

      await expect(movements.getByRole('status')).toHaveText('Movement saved.');

      await personalTopic(page, 'movements');

      await expect(expense).toContainText('873.42');

      await showBudget();

      await expect(line).toContainText('873.42');

      await expect(vaultSync(page)).toHaveText('Waiting for backup');

      const combined = await pending();

      expect(combined.context.revision).toBe(budgetOnly.context.revision);
      expect(combined.ciphertext).not.toBe(budgetOnly.ciphertext);
      expect(combined.nonce).not.toBe(budgetOnly.nonce);

      const [uploaded] = await Promise.all([
        page.waitForRequest((request) => request.url().endsWith('/sync/push')),
        context.setOffline(false),
      ]);

      const { protocols, ...write } = syncPushRequestSchema.parse(uploaded.postDataJSON());

      expect(protocols).toEqual([2]);
      const { writes } = syncBatchSchema.parse(write);

      expect(writes).toHaveLength(2);
      const [block, index] = writes.map(({ envelope }) => envelope);

      expect(block.context.objectId).not.toBe(personalLedgerObjectId);
      expect(index.context.objectId).toBe(personalLedgerObjectId);
      expect(index.context.revision).toBe(2);

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      const stored = await encryptedLedger(page);

      expect(stored.find(({ store }) => store === 'outbox')?.values).toEqual([]);
      const units = stored.flatMap(({ store, values }) => (store === 'units' ? values : []));

      expect(units).toEqual(expect.arrayContaining([block, index]));
    } finally {
      await context.setOffline(false);
    }

    await page.reload();

    await expect(movements).toBeHidden();

    await expect(budgets).toBeHidden();

    const pinField = page.getByRole('region', { name: 'Welcome back' }).getByLabel('Your PIN', { exact: true });

    await pinField.fill(pin);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await expect(line).toContainText('1,578.63');

    await expect(line).toContainText('873.42');

    await personalTopic(page, 'movements');

    await expect(expense).toContainText('873.42');
  },
);

test(
  'discards a quota-rejected account rename and resumes editing',
  { tag: ['@personal', '@sync'] },
  async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.route('**/sync/push', (route) => {
      expect(syncPushRequestSchema.parse(route.request().postDataJSON()).protocol).toBe(1);

      return route.fulfill({ status: 413, json: { error: 'quota_exceeded' } });
    });

    const accounts = page.locator('app-personal-accounts');
    const name = 'Synthetic renamed cash';

    await accounts.getByRole('link', { name: new RegExp(account) }).click();

    await accounts.getByRole('button', { name: `Rename ${account}`, exact: true }).click();

    await accounts.getByRole('list').getByRole('textbox', { name: 'Account name', exact: true }).fill(name);

    await accounts.getByRole('button', { name: 'Save name', exact: true }).click();

    await expect(
      page.getByText('You’ve reached your storage limit. Discard your pending changes to keep editing.'),
    ).toBeVisible();

    const discard = page.getByRole('button', { name: 'Discard change and load synced version', exact: true });

    await expect(discard).toBeEnabled();

    await page.unroute('**/sync/push');

    await discard.click();

    await expect(discard).toHaveCount(0);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await expect(accounts.getByText(account, { exact: true })).toBeVisible();

    const saveName = accounts.getByRole('button', { name: 'Save name', exact: true });

    await expect(saveName).toBeEnabled();

    await accounts.getByRole('list').getByRole('textbox', { name: 'Account name', exact: true }).fill(name);

    const [saved] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/sync/push')),
      saveName.click(),
    ]);

    expect(saved.ok()).toBe(true);

    await expect(accounts.getByText(name, { exact: true })).toBeVisible();
  },
);
