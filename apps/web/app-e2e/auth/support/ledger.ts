import type { Page } from '@playwright/test';

import { expect, saveRecoveryKey } from './fixtures';

export const openPersonal = (page: Page) =>
  page.locator('app-vault-page').getByRole('link', { name: /^(Open personal finances|Abrir finanzas personales)$/ });

export const ledgerAccount = (page: Page, name: string) =>
  page.locator('#personal-accounts').locator('..').getByText(`${name} · MXN 0.00`, { exact: true });

export const vaultSync = (page: Page) => page.locator('app-vault-sync-indicator').getByRole('status');

export async function createLedgerAccount(page: Page, name: string) {
  const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });

  await accounts.getByRole('textbox', { name: 'Account name', exact: true }).fill(name);

  await accounts.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('MXN');

  await accounts.getByRole('button', { name: 'Add account', exact: true }).click();

  await expect(ledgerAccount(page, name)).toBeVisible();
}

export async function publishLedgerAccount(page: Page, name: string) {
  const inVault = /\/vault(?:\/unlock)?$/.test(new URL(page.url()).pathname);

  if (inVault) {
    await openPersonal(page).click();
  }

  await expect(vaultSync(page)).toHaveText('Vault synced');

  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.url().endsWith('/sync/push')),
    createLedgerAccount(page, name),
  ]);

  expect(response.ok()).toBe(true);

  await expect(vaultSync(page)).toHaveText('Vault synced');

  if (!inVault) {
    return;
  }

  await page.goBack();

  await expect(openPersonal(page)).toBeVisible();
}

export async function expectLedgerAccount(page: Page, name: string) {
  const personal = openPersonal(page);

  await expect(personal).toBeVisible();

  const vaultUrl = page.url();

  await personal.click();

  await expect(ledgerAccount(page, name)).toBeVisible();

  await page.goBack();

  await expect(page).toHaveURL(vaultUrl);

  await expect(openPersonal(page)).toBeVisible();
}

export async function setupPersonalVault(page: Page, method: 'pin' | 'passkey', pin = '048261') {
  await page.getByRole('link', { name: 'Set up or link your vault', exact: true }).click();

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (method === 'pin') {
    await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

    await page.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);

    await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Set up with a passkey', exact: true }).click();
  }

  await saveRecoveryKey(page);

  await openPersonal(page).click();

  await expect(vaultSync(page)).toHaveText('Vault synced');
}
