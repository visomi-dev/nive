import type { Page } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';
import { setupPersonalVault } from './support/ledger';
import { moreOptionsTrigger, openOverviewShortcuts } from './support/more-options';

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

async function addAccount(page: Page, name: string, amount: string) {
  const overview = page.locator('app-personal-index');
  const editor = page.locator('app-personal-accounts');

  await overview.getByRole('link', { name: 'Add account', exact: true }).click();

  await expect(page).toHaveURL(/\/personal\/accounts\/add(?:[?#]|$)/);

  await editor.getByLabel('Account name', { exact: true }).fill(name);

  await editor.getByLabel('Opening amount', { exact: true }).fill(amount);

  await editor.getByRole('button', { name: 'Add account', exact: true }).click();

  await expect(editor.getByRole('status')).toHaveText('Account added.');

  await page.goBack();

  await expect(overview.getByRole('region', { name: 'Accounts', exact: true })).toBeVisible();

  const row = overview.getByRole('link', { name: `${name} $${amount}`, exact: true });

  await expect(row).toBeVisible();

  return row;
}

test('opens and adds accounts from the Personal overview', { tag: '@personal' }, async ({ page }) => {
  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin');

  const overview = page.locator('app-personal-index');
  const editor = page.locator('app-personal-accounts');
  const cash = await addAccount(page, 'Synthetic cash', '420');

  await page.context().setOffline(true);

  try {
    await cash.click();

    await expect(page).toHaveURL(/\/personal\/accounts\/detail#[a-f0-9-]+$/);

    await expect(editor.getByRole('heading', { name: 'Synthetic cash', exact: true, level: 1 })).toBeFocused();

    await page.goBack();

    await expect(cash).toBeVisible();
  } finally {
    await page.context().setOffline(false);
  }

  await addAccount(page, 'Synthetic savings', '250');

  const trigger = moreOptionsTrigger(overview, 'Personal shortcuts');
  const menu = await openOverviewShortcuts(overview, 'personal', 'Enter');

  await expect(menu.getByRole('link', { name: 'Budget', exact: true })).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(menu.getByRole('link', { name: 'Goals', exact: true })).toBeFocused();

  await page.keyboard.press('Escape');

  await expect(menu).toBeHidden();

  await expect(trigger).toBeFocused();

  await trigger.tap();

  await expect(menu).toBeVisible();

  await menu.getByRole('button', { name: 'Close options', exact: true }).tap();

  await expect(menu).toBeHidden();

  await expect(trigger).toBeFocused();

  await trigger.tap();

  await menu.getByRole('link', { name: 'Charts', exact: true }).tap();

  await expect(page).toHaveURL(/\/personal\/charts$/);

  await page.getByRole('link', { name: 'Back to Personal', exact: true }).click();

  await overview.getByRole('link', { name: 'View all accounts', exact: true }).click();

  await expect(editor.getByRole('heading', { name: 'Accounts', exact: true, level: 1 })).toBeFocused();
});
