import { expect, signup, test } from './support/fixtures';

test('creates a personal vault with a PIN without passkeys and reopens the saved ledger', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await signup(page);

  await page.getByRole('main').getByRole('link', { name: 'Personal finances', exact: true }).click();

  const vault = page.getByRole('region', { name: 'Personal vault', exact: true });
  const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });
  const pin = vault.getByLabel('Local unlock PIN', { exact: true });
  const accountName = 'Synthetic PIN account';
  const account = accounts.getByRole('listitem').filter({ hasText: accountName });

  await expect(vault).toBeVisible();

  await expect(vault.getByText('Passkey unlock is unavailable here.')).toBeVisible();

  await expect(vault.getByRole('button', { name: 'Create personal vault with a passkey' })).toHaveCount(0);

  await pin.fill('048261');

  await vault.getByLabel('Confirm your new PIN', { exact: true }).fill('048261');

  await vault.getByRole('button', { name: 'Create personal vault with a PIN', exact: true }).click();

  await expect(accounts).toBeVisible();

  await accounts.getByRole('textbox', { name: 'Account name', exact: true }).fill(accountName);

  await accounts.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('MXN');

  await accounts.getByRole('button', { name: 'Add account', exact: true }).click();

  await expect(account).toBeVisible();

  await vault.getByRole('button', { name: 'Lock vault', exact: true }).click();

  await expect(pin).toBeFocused();

  await expect(account).toHaveCount(0);

  await page.reload();

  await expect(pin).toBeVisible();

  await expect(vault.getByLabel('Confirm your new PIN', { exact: true })).toHaveCount(0);

  await pin.fill('048261');

  await vault.getByRole('button', { name: 'Unlock with PIN', exact: true }).click();

  await expect(account).toBeVisible();

  await expect(vault.getByRole('button', { name: 'Lock vault', exact: true })).toBeVisible();
});
