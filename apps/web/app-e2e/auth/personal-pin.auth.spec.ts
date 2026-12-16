import { setupPersonalVault } from './support/ledger';
import { expect, signup, test } from './support/fixtures';

test(
  'sets up the shared vault with a PIN without passkeys and reopens the saved ledger',
  { tag: '@personal' },
  async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

    const vault = page.getByRole('region', { name: 'Vault', exact: true });
    const accounts = page.getByRole('region', { name: 'Accounts and balances', exact: true });
    const pin = vault.getByLabel('Local unlock PIN', { exact: true });
    const accountName = 'Synthetic PIN account';
    const account = accounts.getByRole('listitem').filter({ hasText: accountName });

    await expect(vault).toBeVisible();

    await setupPersonalVault(page, 'pin');

    await expect(accounts).toBeVisible();

    await accounts.getByRole('textbox', { name: 'Account name', exact: true }).fill(accountName);

    await accounts.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('MXN');

    await accounts.getByRole('button', { name: 'Add account', exact: true }).click();

    await expect(account).toBeVisible();

    await vault.getByRole('button', { name: 'Lock vault', exact: true }).click();

    await expect(pin).toBeFocused();

    await expect(account).toHaveCount(0);

    await page.goto('/app/en/personal#personal-movements');

    await page.reload();

    await expect(pin).toBeVisible();

    await expect(vault.getByLabel('Confirm your new PIN', { exact: true })).toHaveCount(0);

    await pin.fill('999999');

    await pin.press('Enter');

    await expect(pin).toBeFocused();

    await expect(pin).toHaveAttribute('aria-invalid', 'true');

    await expect(pin).toHaveAccessibleDescription("6 digits This PIN didn't unlock the vault. Check it and try again.");

    await expect(vault.getByText(/restore from a trusted backup/)).toHaveCount(0);

    await pin.fill('048261');

    await expect(pin).toHaveAccessibleDescription('6 digits');

    await expect(pin).not.toHaveAttribute('aria-invalid');

    await vault.getByRole('button', { name: 'Unlock with PIN', exact: true }).click();

    const history = page.getByRole('heading', { name: 'Movement history', exact: true });

    await expect(history).toBeFocused();

    await expect(history).toBeInViewport();

    await expect(account).toBeVisible();

    await expect(vault.getByRole('button', { name: 'Lock vault', exact: true })).toBeVisible();
  },
);
