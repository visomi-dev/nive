import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { Page } from '@playwright/test';
import { syncPageSchema } from '@visomi-stack/shared-db';

import { openMoreOptions } from './support/more-options';
import {
  authClientHeaders,
  expect,
  requestPairingWithPin,
  signup,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import { openLocalImporter, openStatementDetails } from './support/import';
import {
  completeVaultPull,
  openPersonal,
  openPersonalVaultDetails,
  personalTopic,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';

const account = 'Synthetic paired checking';
const movement = 'Synthetic notebooks';

async function importMovement(page: Page) {
  const importer = page.locator('app-local-import');

  await openLocalImporter(page);

  const file = join(workspaceRoot, 'docs/fixtures/personal-import/statement.csv');

  await importer.locator('input[type=file]').setInputFiles(file);

  await importer.getByRole('button', { name: 'Review assigned rows' }).click();

  const review = importer.locator('app-import-review');

  await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

  await review.getByRole('textbox', { name: 'Account name', exact: true }).fill(account);

  await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

  await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('100');

  await openStatementDetails(review);

  await review.getByRole('textbox', { name: 'Budget category' }).first().fill('Supplies');

  await expect(
    review.getByRole('group', { name: /CSV · Position 2/ }).getByRole('radio', { name: 'Add movement' }),
  ).toBeChecked();

  await review
    .getByRole('group', { name: /CSV · Position 3/ })
    .getByRole('radio', { name: 'Skip' })
    .check();

  await review
    .getByRole('group', { name: /CSV · Position 4/ })
    .getByRole('radio', { name: 'Skip' })
    .check();

  await review.getByRole('button', { name: 'Review all' }).click();

  await completeVaultPull(page, () => review.getByRole('button', { name: 'Save import' }).click());

  await expect(
    page.locator('app-personal-movements').getByRole('link', { name: 'Accounts', exact: true }),
  ).toBeVisible();
}

async function expectImportedLedger(page: Page) {
  const accounts = page.locator('app-personal-accounts');
  const movements = page.locator('app-personal-movements');

  await personalTopic(page, 'accounts');

  await expect(accounts.getByRole('link', { name: new RegExp(account) })).toContainText('$75.50');

  await personalTopic(page, 'movements');

  await expect(movements.locator('[data-movement-row]').filter({ hasText: movement })).toContainText('24.50');
}

async function renameAccount(page: Page, name: string, currentName = account) {
  const accounts = page.locator('app-personal-accounts');

  await personalTopic(page, 'accounts');

  await accounts.getByRole('link', { name: new RegExp(currentName) }).click();

  const row = accounts.locator('li[tabindex="-1"]');

  const accountOptions = await openMoreOptions(page);

  await accountOptions.getByRole('button', { name: `Rename ${currentName}`, exact: true }).click();

  await row.getByLabel('Account name', { exact: true }).fill(name);

  await row.getByRole('button', { name: 'Save name', exact: true }).click();

  await expect(accounts.getByRole('heading', { name, exact: true, level: 1 })).toBeVisible();

  await expect(row).toContainText('$75.50');
}

test(
  'pairing restores the ledger and a conflicting offline edit survives an unverifiable backup',
  { tag: ['@pairing', '@sync', '@backup'] },
  async ({ page, browser }, info) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await importMovement(page);

    await expectImportedLedger(page);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await openPersonalVaultDetails(page);

    const workspace = page.url();

    await waitForRequestWindow(37);

    await page.getByRole('link', { name: 'Link a device', exact: true }).click();

    const storageState = await page.context().storageState();
    const device = await browser.newContext({
      storageState,
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await device.newPage();

      await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await peer.goto(workspace);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await peer.getByLabel('Your PIN', { exact: true }).fill('208146');

      await peer.getByLabel('Repeat your PIN', { exact: true }).fill('208146');

      await requestPairingWithPin(peer);

      const code = peer.getByRole('status', { name: /^Pairing code, / });

      await expect(code).toHaveText(/^\d{4} \d{4}$/);

      await page.getByRole('link', { name: 'Review request', exact: true }).click();

      const pairingCode = await code.innerText();

      await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

      await page.getByLabel('Your PIN', { exact: true }).fill('048261');

      await page.getByRole('button', { name: 'Approve this device', exact: true }).click();

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

      await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click({ timeout: 45_000 });

      await completeVaultPull(peer, () => openPersonal(peer).click());

      await expectImportedLedger(peer);

      await waitForRequestWindow(23);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await page.goto(workspace);

      await page.getByLabel('Your PIN', { exact: true }).fill('048261');

      await completeVaultPull(page, () => openPersonal(page).click());

      await expectImportedLedger(page);

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await expect(vaultSync(peer)).toHaveText('Your data is synced');

      const localName = 'Synthetic offline rename';
      const remoteName = 'Synthetic synchronized rename';

      await waitForRequestWindow(24);

      await page.context().setOffline(true);

      try {
        await expect(vaultSync(page)).toHaveText('Your data is offline');

        await renameAccount(page, localName);

        await expect(vaultSync(page)).toHaveText('Waiting for backup');

        const [published] = await Promise.all([
          peer.waitForResponse((response) => response.url().endsWith('/sync/push')),
          renameAccount(peer, remoteName),
        ]);

        expect(published.ok()).toBe(true);

        await expect(vaultSync(peer)).toHaveText('Your data is synced');

        // The offline draft detects the newer index during its reconnect pull.
        await page.context().setOffline(false);
      } finally {
        await page.context().setOffline(false);
      }

      const conflict = page.getByRole('alert').filter({
        hasText: 'Your change couldn’t sync. Load the synced version before editing again.',
      });
      const discard = page.getByRole('button', { name: 'Discard change and load synced version', exact: true });
      const local = page.getByRole('region', { name: localName, exact: true });
      const latestName = 'Synthetic latest rename';
      const remote = page.getByRole('region', { name: latestName, exact: true });

      await expect(conflict).toBeVisible();

      await expect(local).toContainText('$75.50');

      await expect(page.getByRole('region', { name: remoteName, exact: true })).toHaveCount(0);

      await expect(peer.getByRole('region', { name: remoteName, exact: true })).toContainText('$75.50');

      // Leave a newer revision for the discard action to authenticate.
      await renameAccount(peer, latestName, remoteName);

      await expect(vaultSync(peer)).toHaveText('Your data is synced');

      await page.bringToFront();

      let sentCorruptBackup = false;

      // The replica must verify the replacement before honoring the explicit discard.
      await page.route(
        '**/sync/pull',
        async (route) => {
          const response = await route.fetch();
          const raw = await response.json();
          const backup = syncPageSchema.parse(raw);
          const { envelope } = backup.events[0];

          envelope.ciphertext = (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1);

          await route.fulfill({ response, json: backup });

          sentCorruptBackup = true;
        },
        { times: 1 },
      );

      await discard.click();

      await expect.poll(() => sentCorruptBackup).toBe(true);

      await expect(page.getByRole('alert').filter({ hasText: 'We couldn’t verify the encrypted data' })).toBeVisible();

      await expect(conflict).toBeVisible();

      await expect(local).toContainText('$75.50');

      await expect(remote).toHaveCount(0);

      await discard.click();

      await expect(conflict).toHaveCount(0);

      await expect(local).toHaveCount(0);

      await expect(remote).toContainText('$75.50');

      await personalTopic(page, 'movements');

      await expect(
        page.getByRole('list', { name: 'Movement list' }).getByText(movement, { exact: true }),
      ).toBeVisible();

      await expect(vaultSync(page)).toHaveText('Your data is synced');
    } finally {
      await device.close();
    }
  },
);
