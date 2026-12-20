import { expect, signup, test } from './support/fixtures';
import { createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });

test('records a partial shopping purchase as one budget expense', { tag: '@personal' }, async ({ page }) => {
  await signup(page);

  await page.locator('nav[appUI="navbar"]').getByRole('button', { name: 'Menu', exact: true }).click();

  await page.locator('#mobile-navigation').getByRole('link', { name: 'Personal finances', exact: true }).click();

  await setupPersonalVault(page, 'pin', '048261');

  await createLedgerAccount(page, 'Synthetic cash');

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  const budgets = page.getByRole('region', { name: 'Budget plan' });
  const shopping = page.getByRole('region', { name: 'Shopping lists' });
  const movements = page.getByRole('list', { name: 'Movement list' });
  const amounts = budgets.getByRole('list', { name: 'Budget lines' }).getByRole('listitem').locator('dd');

  await budgets.getByLabel('Budget account').selectOption({ label: 'Synthetic cash (MXN)' });

  await budgets.getByLabel('Budget category').fill('Books');

  await budgets.getByLabel('Planned amount').fill('100');

  await budgets.getByRole('button', { name: 'Save budget' }).click();

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await shopping.getByLabel('List name').fill('Synthetic reading list');

  await shopping.getByLabel('Shopping account').selectOption({ label: 'Synthetic cash (MXN)' });

  await shopping.getByRole('combobox', { name: 'Category', exact: true }).fill('Books');

  await shopping.getByRole('button', { name: 'Create list' }).click();

  const list = shopping.getByRole('article', { name: 'Synthetic reading list' });

  await expect(list.getByRole('heading', { name: 'Synthetic reading list' })).toBeFocused();

  for (const [name, estimate] of [
    ['Notebook', '20'],
    ['Pencil', '5'],
  ]) {
    await list.getByRole('button', { name: 'Add item' }).click();

    await expect(list.getByLabel('Item name')).toBeFocused();

    await list.getByLabel('Item name').fill(name);

    await list.getByLabel('Estimated amount (optional)').fill(estimate);

    await list.getByRole('button', { name: 'Save changes' }).click();

    await expect(list.getByRole('list', { name: 'Pending items' }).getByText(name)).toBeVisible();
  }

  await expect(list.getByText(/Estimated MXN\s25\.00/)).toBeVisible();

  await expect(list.getByText(/MXN\s100\.00 available/)).toBeVisible();

  await expect(amounts).toHaveText(['MXN 100.00', 'MXN 0.00', 'MXN 0.00', 'MXN 100.00']);

  await expect(movements.getByText('No movements yet.')).toBeVisible();

  await list.getByRole('button', { name: 'Record purchase' }).click();

  await expect(list.getByRole('checkbox', { name: 'Notebook' })).toBeChecked();

  await expect(list.getByRole('checkbox', { name: 'Pencil' })).toBeChecked();

  await list.getByRole('checkbox', { name: 'Pencil' }).uncheck();

  await list.getByLabel('Actual total').fill('18');

  await list.getByLabel('Note (optional)').fill('Synthetic notebook purchase');

  await list.getByRole('button', { name: 'Record purchase' }).click();

  await expect(shopping.getByRole('status')).toHaveText('Purchase recorded.');

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await expect(movements.locator(':scope > li')).toHaveCount(1);

  await expect(movements.getByText('Synthetic notebook purchase')).toBeVisible();

  await expect(amounts).toHaveText(['MXN 100.00', 'MXN 18.00', 'MXN 0.00', 'MXN 82.00']);

  await expect(list.getByText(/MXN\s82\.00 available/)).toBeVisible();

  await expect(list.getByRole('list', { name: 'Pending items' }).getByRole('listitem')).toHaveCount(1);

  await expect(list.getByRole('list', { name: 'Pending items' })).toContainText('Pencil');

  await expect(list.getByText('Notebook', { exact: true })).toBeVisible();
});
