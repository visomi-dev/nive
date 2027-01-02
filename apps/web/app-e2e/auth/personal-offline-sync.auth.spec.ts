import { personalLedgerObjectId } from '@nive/finance';
import { syncBatchSchema, syncPushRequestSchema, wrappedKeySchema } from '@visomi-stack/shared-db';

import { discardKeptChange, keptChangeNotice } from './support/kept-change';
import { openMoreOptions } from './support/more-options';
import { expect, signup, test } from './support/fixtures';
import { beginMovement, createLedgerAccount, personalTopic, setupPersonalVault, vaultSync } from './support/ledger';
import { expectEmptyPersonalOutbox, expectPersonalDraft } from './support/personal-draft';
import { encryptedLedger, verifyPushRetry } from './support/sync-retry';

const account = 'Synthetic offline cash';
const category = 'Synthetic offline books';
const note = 'Synthetic expense recorded offline';
const pin = '048261';

test(
  'retries an unanswered Personal expense push and saves it once',
  { tag: ['@personal', '@sync'] },
  async ({ page }) => {
    test.setTimeout(120_000);
    const description = 'Synthetic expense with a lost receipt';

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await beginMovement(page, 'Expense');

    const movements = page.locator('app-personal-movements');

    await movements.getByText('Change note, account or date', { exact: true }).click();

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

    await movements.getByLabel('Amount', { exact: true }).fill('8');

    await movements.getByLabel('Note', { exact: true }).fill(description);

    await verifyPushRetry(page, () => movements.getByRole('button', { name: 'Save movement' }).click());

    await personalTopic(page, 'movements');

    await expect(movements.getByRole('list', { name: 'Movement list' }).getByText(description)).toHaveCount(1);
  },
);

test(
  'saves a budget and expense offline and restores both after backup and reload',
  { tag: ['@personal', '@sync'] },
  async ({ page, context }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/app/en/personal');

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
      .locator('[data-movement-row]')
      .filter({ hasText: note });
    const showBudget = async () => {
      await personalTopic(page, 'budget');

      await budgets.getByRole('link', { name: new RegExp(category) }).click();
    };
    const pending = async () => {
      const rows = await encryptedLedger(page);
      const outbox = rows.find(({ store }) => store === 'outbox');
      const plaintext = [note, category, '"157863"', '"87342"', '1578.63', '873.42'];
      const entries = expectPersonalDraft(outbox, plaintext);
      const persisted = JSON.stringify(rows);
      const storedKeys = rows.flatMap(({ store, values }) => (store === 'keys' ? values : []));

      for (const secret of plaintext) {
        expect(persisted.includes(secret)).toBe(false);
      }

      expect(/(?:[:[,]\s*)(?:157863|87342)(?=\s*[,}\]])/.test(persisted)).toBe(false);
      expect(storedKeys.length).toBeGreaterThan(0);
      expect(
        storedKeys.every((key) => wrappedKeySchema.safeParse((key as { envelope: unknown }).envelope).success),
      ).toBe(true);

      return entries;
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

      expect(combined.draft.context.revision).toBe(budgetOnly.draft.context.revision);
      expect(combined.draft.ciphertext === budgetOnly.draft.ciphertext).toBe(false);
      expect(combined.draft.nonce === budgetOnly.draft.nonce).toBe(false);
      expect(combined.copy.ciphertext === budgetOnly.copy.ciphertext).toBe(false);
      expect(combined.copy.nonce === budgetOnly.copy.nonce).toBe(false);

      const [uploaded] = await Promise.all([
        page.waitForRequest((request) => request.url().endsWith('/sync/push')),
        context.setOffline(false),
      ]);

      const { protocols, ...write } = syncPushRequestSchema.parse(uploaded.postDataJSON());

      expect(protocols).toEqual([2]);
      const { writes } = syncBatchSchema.parse(write);

      expect(writes).toHaveLength(2);
      const [block, index] = writes.map(({ envelope }) => envelope);

      expect(uploaded.postData()?.includes(combined.copy.ciphertext)).toBe(false);
      expect(block.context.objectId).not.toBe(personalLedgerObjectId);
      expect(index.context.objectId).toBe(personalLedgerObjectId);
      expect(index.context.revision).toBe(2);
      expect(writes.map(({ envelope }) => envelope.context.schemaVersion)).toEqual([1, 1]);

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await expectEmptyPersonalOutbox(page);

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

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.route('**/sync/push', (route) => {
      expect(syncPushRequestSchema.parse(route.request().postDataJSON()).writes).toHaveLength(1);

      return route.fulfill({ status: 413, json: { error: 'quota_exceeded' } });
    });

    const accounts = page.locator('app-personal-accounts');
    const name = 'Synthetic renamed cash';

    await accounts.getByRole('link', { name: new RegExp(account) }).click();

    const accountOptions = await openMoreOptions(accounts);

    await accountOptions.getByRole('button', { name: `Rename ${account}`, exact: true }).click();

    await accounts.getByRole('list').getByRole('textbox', { name: 'Account name', exact: true }).fill(name);

    await accounts.getByRole('button', { name: 'Save name', exact: true }).click();

    await expect(
      page.getByText('You’ve reached your storage limit. Discard your pending changes to keep editing.'),
    ).toBeVisible();

    const discard = keptChangeNotice(page).getByRole('button', { name: 'Discard', exact: true });

    await expect(discard).toBeEnabled();

    await page.unroute('**/sync/push');

    await discardKeptChange(page);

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
