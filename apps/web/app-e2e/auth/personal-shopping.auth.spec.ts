import { setTimeout as delay } from 'node:timers/promises';

import { expect, signup, test } from './support/fixtures';
import { createLedgerAccount, personalTopic, setupPersonalVault, vaultSync } from './support/ledger';

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });

test('records a partial shopping purchase as one budget expense', { tag: '@personal' }, async ({ page }) => {
  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', '048261');

  await createLedgerAccount(page, 'Synthetic cash');

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  const budgets = page.locator('app-personal-budgets');
  const shopping = page.locator('app-personal-shopping');
  const movements = page.getByRole('list', { name: 'Movement list' });
  const amounts = budgets.getByRole('list', { name: 'Budget lines' }).getByRole('listitem').locator('dd');

  await personalTopic(page, 'budget');

  await budgets.getByRole('link', { name: 'Create budget' }).click();

  await budgets.getByLabel('Budget account').selectOption({ label: 'Synthetic cash (MXN)' });

  await budgets.getByLabel('Budget category').fill('Books');

  await budgets.getByLabel('Planned amount').fill('100');

  await budgets.getByRole('button', { name: 'Save budget' }).click();

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await personalTopic(page, 'shopping');

  await shopping.getByRole('link', { name: 'Create list' }).click();

  await shopping.getByLabel('List name').fill('Synthetic reading list');

  await shopping.getByLabel('Shopping account').selectOption({ label: 'Synthetic cash (MXN)' });

  await shopping.getByRole('combobox', { name: 'Category', exact: true }).fill('Books');

  await shopping.getByRole('button', { name: 'Create list' }).click();

  const list = shopping.getByRole('article', { name: 'Synthetic reading list' });

  await expect(shopping.getByRole('heading', { name: 'Synthetic reading list', level: 1 })).toBeFocused();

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

  await expect(list.getByText('Estimated total', { exact: true })).toBeVisible();

  await expect(list.getByText('$25', { exact: true })).toBeVisible();

  await expect(list.getByText(/\$100 available/)).toBeVisible();

  await page
    .getByRole('navigation', { name: 'Primary navigation' })
    .getByRole('link', { name: 'Personal', exact: true })
    .click();

  const toPay = page.getByRole('region', { name: 'To pay' });
  const pending = toPay.getByRole('link', { name: /Synthetic reading list/ });

  await expect(pending).toContainText('$25');

  await expect(pending.locator('time')).toHaveCount(0);

  await expect(pending).toHaveCSS('border-bottom-width', '0px');

  await pending.click();

  await expect(list).toBeVisible();

  const notebook = list
    .getByRole('list', { name: 'Pending items' })
    .getByRole('listitem')
    .filter({ hasText: 'Notebook' });

  await expect(notebook.getByRole('button')).toHaveCount(1);

  await notebook.getByRole('button', { name: /Notebook/ }).click();

  await expect(notebook.getByLabel('Item name', { exact: true })).toBeFocused();

  await expect(notebook.getByRole('button', { name: /Remove item/ })).toBeVisible();

  await notebook.getByRole('button', { name: 'Cancel' }).click();

  const openBudgetDetail = async () => {
    await personalTopic(page, 'budget');

    await budgets.getByRole('link', { name: /Books/ }).click();
  };

  await openBudgetDetail();

  await expect(amounts).toHaveText(['$100', '$0']);

  await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$100');

  await personalTopic(page, 'movements');

  await expect(
    page
      .getByRole('region', { name: 'Movements', exact: true })
      .getByText('See where your money goes as you add movements.', { exact: true }),
  ).toBeVisible();

  await expect(movements.locator('[data-movement-row]')).toHaveCount(0);

  await personalTopic(page, 'shopping');

  await shopping.getByRole('link', { name: /Synthetic reading list/ }).click();

  await list.getByRole('button', { name: 'Record purchase' }).click();

  await expect(list.getByRole('checkbox', { name: 'Notebook' })).toBeChecked();

  await expect(list.getByRole('checkbox', { name: 'Pencil' })).toBeChecked();

  await list.getByRole('checkbox', { name: 'Pencil' }).uncheck();

  await list.getByLabel('Actual total').fill('18');

  await list.getByLabel('Note (optional)').fill('Synthetic notebook purchase');

  await list.getByRole('button', { name: 'Record purchase' }).click();

  await expect(shopping.getByRole('status')).toHaveText('Purchase recorded.');

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await expect(list.getByText(/\$82 available/)).toBeVisible();

  await expect(list.getByRole('list', { name: 'Pending items' }).getByRole('listitem')).toHaveCount(1);

  await expect(list.getByRole('list', { name: 'Pending items' })).toContainText('Pencil');

  await expect(list.getByText('Notebook', { exact: true })).toBeVisible();

  await personalTopic(page, 'movements');

  await expect(movements.locator('[data-movement-row]')).toHaveCount(1);

  await expect(movements.getByText('Synthetic notebook purchase')).toBeVisible();

  await openBudgetDetail();

  await expect(amounts).toHaveText(['$100', '$18']);

  await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$82');
});

test('adds an account when the backup takes over five seconds', { tag: '@personal' }, async ({ page }) => {
  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin');

  await page.route(
    '**/sync/push',
    async (route) => {
      const response = await route.fetch();

      await delay(6_000);

      await route.fulfill({ response });
    },
    { times: 1 },
  );

  const submit = page.locator('app-personal-accounts').getByRole('button', { name: 'Add account', exact: true });
  const expectProgress = async () => {
    await page.waitForRequest('**/sync/push');

    await expect(submit).toHaveAttribute('aria-busy', 'true');
  };

  await Promise.all([expectProgress(), createLedgerAccount(page, 'Synthetic slow backup account')]);
});
