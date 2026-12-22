import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { Page } from '@playwright/test';
import { syncPageSchema } from '@visomi-stack/shared-db';

import { authClientHeaders, expect, requestPairingWithPin, signup, test } from './support/fixtures';
import { openLocalImporter } from './support/import';
import { completeVaultPull, openPersonal, setupPersonalVault, vaultSync } from './support/ledger';

const account = 'Synthetic paired checking';
const movement = 'Synthetic notebooks';

async function importMovement(page: Page) {
  const importer = page.locator('app-local-import');

  await openLocalImporter(importer);

  const file = join(workspaceRoot, 'docs/fixtures/personal-import/statement.csv');

  await importer.locator('input[type=file]').setInputFiles(file);

  await importer.getByRole('button', { name: 'Review assigned rows' }).click();

  const review = importer.locator('app-import-review');

  await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

  await review.getByRole('textbox', { name: 'Account name', exact: true }).fill(account);

  await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

  await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('100');

  await review.getByRole('textbox', { name: 'Budget category' }).first().fill('Supplies');

  await expect(
    review.getByRole('group', { name: /CSV · Row 2/ }).getByRole('radio', { name: 'Add movement' }),
  ).toBeChecked();

  await review
    .getByRole('group', { name: /CSV · Row 3/ })
    .getByRole('radio', { name: 'Skip row' })
    .check();

  await review
    .getByRole('group', { name: /CSV · Row 4/ })
    .getByRole('radio', { name: 'Skip row' })
    .check();

  await review.getByRole('button', { name: 'Review exact values' }).click();

  await review.getByRole('button', { name: 'Approve and save import' }).click();
}

async function expectImportedLedger(page: Page) {
  const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });
  const movements = page.getByRole('region', { name: 'Movements', exact: true });

  await expect(accounts.getByText(`${account} · MXN 75.50`, { exact: true })).toBeVisible();

  await expect(movements.getByRole('listitem').filter({ hasText: movement })).toContainText('24.50');
}

async function renameAccount(page: Page, name: string, currentName = account) {
  const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });
  const row = accounts.getByRole('listitem').filter({ hasText: currentName });

  await row.getByRole('button', { name: `Rename ${currentName}`, exact: true }).click();

  await row.getByLabel('Account name', { exact: true }).fill(name);

  await row.getByRole('button', { name: 'Save name', exact: true }).click();

  await expect(accounts.getByText(`${name} · MXN 75.50`, { exact: true })).toBeVisible();
}

test(
  'pairing restores the ledger and a conflicting offline edit survives an unverifiable backup',
  { tag: ['@pairing', '@sync', '@backup'] },
  async ({ page, browser }, info) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

    await setupPersonalVault(page, 'pin');

    await importMovement(page);

    await expectImportedLedger(page);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.goBack();

    await expect(openPersonal(page)).toBeVisible();

    const workspace = page.url();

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

      await peer.getByLabel('Local unlock PIN', { exact: true }).fill('208146');

      await peer.getByLabel('Confirm your new PIN', { exact: true }).fill('208146');

      await requestPairingWithPin(peer);

      const code = peer.getByRole('status', { name: /^Pairing code, / });

      await expect(code).toHaveText(/^\d{4} \d{4}$/);

      await page.getByRole('link', { name: 'Review request', exact: true }).click();

      const pairingCode = await code.innerText();

      await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

      await page.getByLabel('Confirm local PIN', { exact: true }).fill('048261');

      await page.getByRole('button', { name: 'Approve this device', exact: true }).click();

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

      await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click({ timeout: 45_000 });

      await completeVaultPull(peer, () => openPersonal(peer).click());

      await expectImportedLedger(peer);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await page.goto(workspace);

      await page.getByLabel('Local unlock PIN', { exact: true }).fill('048261');

      await completeVaultPull(page, () => openPersonal(page).click());

      await expectImportedLedger(page);

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await expect(vaultSync(peer)).toHaveText('Your data is synced');

      const localName = 'Synthetic offline rename';
      const remoteName = 'Synthetic synchronized rename';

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
      const local = page.getByText(`${localName} · MXN 75.50`, { exact: true });
      const latestName = 'Synthetic latest rename';
      const remote = page.getByText(`${latestName} · MXN 75.50`, { exact: true });

      await expect(conflict).toBeVisible();

      await expect(local).toBeVisible();

      await expect(page.getByText(`${remoteName} · MXN 75.50`, { exact: true })).toHaveCount(0);

      await expect(peer.getByText(`${remoteName} · MXN 75.50`, { exact: true })).toBeVisible();

      // Leave a newer revision for the discard action to authenticate.
      await renameAccount(peer, latestName, remoteName);

      await expect(vaultSync(peer)).toHaveText('Your data is synced');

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
        },
        { times: 1 },
      );

      await discard.click();

      await expect(page.getByRole('alert').filter({ hasText: 'We couldn’t verify the encrypted data' })).toBeVisible();

      await expect(conflict).toBeVisible();

      await expect(local).toBeVisible();

      await expect(remote).toHaveCount(0);

      await discard.click();

      await expect(conflict).toHaveCount(0);

      await expect(local).toHaveCount(0);

      await expect(remote).toBeVisible();

      await expect(
        page.getByRole('list', { name: 'Movement list' }).getByText(movement, { exact: true }),
      ).toBeVisible();

      await expect(vaultSync(page)).toHaveText('Your data is synced');
    } finally {
      await device.close();
    }
  },
);
