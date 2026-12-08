import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { Page } from '@playwright/test';

import { expect, expireSession, passkeySignup, signup, test, virtualPasskey } from './support/fixtures';
import { completeVaultPull, setupPersonalVault } from './support/ledger';

const pin = '048261';
const importUnlockMethod = (browser: string) => (browser === 'chromium' ? 'passkey' : 'pin');

async function signUpForImport(page: Page, method: 'passkey' | 'pin') {
  if (method === 'passkey') {
    await virtualPasskey(page);

    return passkeySignup(page);
  }

  return signup(page);
}

const unlockButton = (page: Page, method: 'passkey' | 'pin') =>
  page.getByRole('button', {
    name: method === 'passkey' ? 'Unlock with vault passkey' : 'Unlock with PIN',
    exact: true,
  });

async function unlock(page: Page, method: 'passkey' | 'pin') {
  if (method === 'pin') {
    await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);
  }

  await unlockButton(page, method).click();
}

test(
  'applies only the reviewed local batch and keeps returning vaults out of first use',
  { tag: '@personal-import' },
  async ({ page, browserName }) => {
    const method = importUnlockMethod(browserName);

    await signUpForImport(page, method);

    await page.getByRole('main').getByRole('link', { name: 'Personal finances', exact: true }).click();

    await page.getByRole('link', { name: 'Bring my transactions', exact: true }).click();

    await page.getByRole('link', { name: 'Import in Nive', exact: true }).click();

    await setupPersonalVault(page, method, pin);

    await expect(page.getByRole('heading', { name: 'Import in Nive' })).toBeVisible();

    const file = join(workspaceRoot, 'docs/fixtures/personal-import/statement.csv');
    const importer = page.locator('app-local-import');
    const input = importer.locator('input[type=file]');

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review mapped rows' }).click();

    const review = importer.locator('app-import-review');

    await review.getByRole('button', { name: 'Reject proposal' }).click();

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review mapped rows' }).click();

    await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

    await review.getByRole('textbox', { name: 'Account name', exact: true }).fill('Synthetic local account');

    await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

    await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('0');

    const decisions = await review.getByRole('combobox', { name: 'Row decision' }).all();

    for (const decision of decisions) {
      await decision.selectOption('post');
    }

    await review.getByRole('button', { name: 'Review exact values' }).click();

    await expect(page.getByRole('heading', { name: 'Import complete' })).toHaveCount(0);

    const [backup] = await completeVaultPull(page, () =>
      Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/sync/push')),
        review.getByRole('button', { name: 'Approve and save batch' }).click(),
      ]),
    );

    expect(backup.ok()).toBe(true);

    const result = page.getByRole('region', { name: 'Import complete' });

    await expect(result.getByRole('heading')).toBeFocused();

    await expect(result.getByRole('link', { name: 'Accounts' })).toBeVisible();

    await expect(result.getByRole('link', { name: 'Budgets' })).toHaveCount(0);

    await result.getByRole('link', { name: 'Movements' }).click();

    await expect(page.getByRole('heading', { name: 'Movements', exact: true })).toBeFocused();

    const movements = page.getByRole('list', { name: 'Movement list' }).getByRole('listitem');

    await expect(movements).toHaveCount(3);

    await importer.locator('summary').click();

    await input.setInputFiles(file);

    await importer.getByRole('button', { name: 'Review mapped rows' }).click();

    await expect(importer.getByText('This batch is already in the vault.')).toBeVisible();

    await expect(movements).toHaveCount(3);

    await page.getByRole('button', { name: 'Lock vault' }).click();

    await expect(page.getByRole('heading', { name: 'Import in Nive', exact: true })).toHaveCount(0);

    await expect(unlockButton(page, method)).toBeVisible();

    await page.reload();

    await unlock(page, method);

    await expect(movements).toHaveCount(3);

    await expect(page.getByRole('heading', { name: 'Import in Nive', exact: true })).toHaveCount(0);
  },
);

test(
  'checks the vault deadline on return from a hidden tab and keeps account expiry separate',
  { tag: '@personal-import' },
  async ({ page, browserName }) => {
    const method = importUnlockMethod(browserName);

    const email = await signUpForImport(page, method);

    await page.getByRole('main').getByRole('link', { name: 'Personal finances', exact: true }).click();

    const create = page.getByRole('link', { name: 'Set up or link your vault', exact: true });
    const locked = unlockButton(page, method);
    const open = page.getByRole('button', { name: 'Lock vault', exact: true });

    await expect(create).toBeVisible();

    await expect(locked).toHaveCount(0);

    await page.clock.install();

    await setupPersonalVault(page, method, pin);

    await expect(open).toBeVisible();

    // Measure from the hidden transition after setup, without running scheduled timeout callbacks.
    const hiddenAt = await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));

      return Date.now();
    });

    await page.clock.setSystemTime(hiddenAt + 4 * 60_000);

    await expect(open).toBeVisible();

    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown')));

    await page.clock.setSystemTime(hiddenAt + 5 * 60_000);

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expect(locked).toBeVisible();

    await expect(page).toHaveURL(/\/app\/en\/personal$/);

    await expect(page.getByRole('region', { name: 'Movements' })).toHaveCount(0);

    await unlock(page, method);

    await expect(open).toBeVisible();

    await page.reload();

    await expect(locked).toBeVisible();

    await expireSession(email);

    await page.reload();

    await expect(page).toHaveURL(/\/auth\/sign-in\?returnTo=%2Fpersonal$/);
  },
);
