import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { Page } from '@playwright/test';

import { expect, requestPairingWithPin, signup, test } from './support/fixtures';
import { completeVaultPull, openPersonal, setupPersonalVault, vaultSync } from './support/ledger';

const account = 'Synthetic paired checking';
const movement = 'Synthetic notebooks';

async function importMovement(page: Page) {
  const importer = page.locator('app-local-import');

  await importer.locator('summary').click();

  const file = join(workspaceRoot, 'docs/fixtures/personal-import/statement.csv');

  await importer.locator('input[type=file]').setInputFiles(file);

  await importer.getByRole('button', { name: 'Review mapped rows' }).click();

  const review = importer.locator('app-import-review');

  await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

  await review.getByRole('textbox', { name: 'Account name', exact: true }).fill(account);

  await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

  await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('100');

  const decisions = review.getByRole('combobox', { name: 'Row decision' });

  await decisions.nth(0).selectOption('post');

  await decisions.nth(1).selectOption('skip');

  await decisions.nth(2).selectOption('skip');

  await review.getByRole('button', { name: 'Review exact values' }).click();

  await review.getByRole('button', { name: 'Approve and save batch' }).click();
}

async function expectImportedLedger(page: Page) {
  const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });
  const movements = page.getByRole('region', { name: 'Movements', exact: true });

  await expect(accounts.getByText(`${account} · MXN 75.50`, { exact: true })).toBeVisible();

  await expect(movements.getByRole('listitem').filter({ hasText: movement })).toContainText('24.50');
}

test(
  'an eight-digit pairing restores a personal account and its movement on a second device',
  { tag: '@pairing' },
  async ({ page, browser }, info) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.getByRole('main').getByRole('link', { name: 'Personal finances', exact: true }).click();

    await setupPersonalVault(page, 'pin');

    await importMovement(page);

    await expectImportedLedger(page);

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await page.goBack();

    await expect(openPersonal(page)).toBeVisible();

    const workspace = page.url();

    await page.getByRole('link', { name: 'Link a device', exact: true }).click();

    const storageState = await page.context().storageState();
    const device = await browser.newContext({
      storageState,
      baseURL: info.project.use.baseURL,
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

      await peer.getByRole('link', { name: 'Open vault', exact: true }).click({ timeout: 45_000 });

      await completeVaultPull(peer, () => openPersonal(peer).click());

      await expectImportedLedger(peer);
    } finally {
      await device.close();
    }
  },
);
