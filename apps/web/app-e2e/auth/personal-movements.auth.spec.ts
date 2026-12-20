import type { Locator } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';
import { setupPersonalVault, vaultSync } from './support/ledger';

async function addAccount(accounts: Locator, name: string, opening: string) {
  const nameField = accounts.getByLabel('Account name', { exact: true });
  const openingField = accounts.getByLabel('Opening amount', { exact: true });

  await nameField.fill(name);

  await openingField.fill(opening);

  await accounts.getByRole('button', { name: 'Add account' }).click();

  await expect(accounts.getByRole('listitem').filter({ hasText: name })).toBeVisible();

  await expect(accounts.getByRole('status')).toHaveText('Account added.');

  await expect(nameField).toHaveValue('');

  await expect(openingField).toHaveValue('');

  await expect(accounts.getByLabel('Currency', { exact: true })).toHaveValue('MXN');

  await expect(nameField).toBeFocused();
}

function localToday(): string {
  const today = new Date();

  return [today.getFullYear(), today.getMonth() + 1, today.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
}

test('manages accounts and reconciles manual movements in a PIN vault', { tag: '@personal' }, async ({ page }) => {
  await signup(page);

  await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

  await setupPersonalVault(page, 'pin');

  const accounts = page.getByRole('region', { name: 'Accounts and balances' });
  const movements = page.getByRole('region', { name: 'Movements' });
  const rows = movements.getByRole('list', { name: 'Movement list' }).locator(':scope > li');
  const synced = () => expect(vaultSync(page)).toHaveText('Your data is synced');
  const today = localToday();
  const checking = accounts.getByRole('listitem').filter({ hasText: 'Checking' });
  const savings = accounts.getByRole('listitem').filter({ hasText: 'Savings' });

  const filters = movements.getByLabel('Account', { exact: true });

  await expect(filters).toHaveCount(0);

  await movements.getByRole('link', { name: 'Add an account' }).press('Enter');

  await expect(accounts.getByRole('heading', { name: 'Add an account' })).toBeFocused();

  await expect(accounts.getByRole('heading', { name: 'Add an account' })).toBeInViewport();

  await page.goBack();

  await addAccount(accounts, 'Checking', '100');

  await synced();

  await addAccount(accounts, 'Savings', '0');

  await synced();

  await checking.getByRole('button', { name: 'Rename Checking' }).click();

  await expect(checking.getByLabel('Account name')).toBeFocused();

  await checking.getByLabel('Account name').fill('Checking MX');

  await checking.getByRole('button', { name: 'Save name' }).click();

  await expect(checking).toBeFocused();

  await expect(checking).toContainText('Checking MX · MXN 100.00');

  await synced();

  const kind = movements.getByLabel('Movement type', { exact: true }).first();
  const source = movements.getByLabel('Source account', { exact: true });
  const destination = movements.getByLabel('Destination account', { exact: true });
  const movementDate = movements.getByLabel('Date', { exact: true });
  const movementAmount = movements.getByLabel('Amount', { exact: true });
  const categoryField = movements.getByRole('textbox', { name: 'Category', exact: true });
  const noteField = movements.getByLabel('Note', { exact: true });
  const add = async (amount: string, note: string, category = '') => {
    await movementAmount.fill(amount);

    await categoryField.fill(category);

    await noteField.fill(note);

    await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(rows.filter({ hasText: note })).toBeVisible();

    await synced();

    await expect(movements.getByRole('status')).toHaveText('Movement saved.');

    await expect(movementAmount).toHaveValue('');

    await expect(categoryField).toHaveValue('');

    await expect(noteField).toHaveValue('');

    await expect(kind).toBeFocused();
  };

  await kind.selectOption('expense');

  await source.selectOption({ label: 'Checking MX (MXN)' });

  await movementDate.fill(today);

  await add('12', 'Synthetic books', 'Books');

  await expect(kind).toHaveValue('expense');

  await expect(source.locator('option:checked')).toHaveText('Checking MX (MXN)');

  await expect(movementDate).toHaveValue(today);

  const todaySummary = page.getByRole('region', { name: 'Today', exact: true });
  const budgetHeading = page.getByRole('heading', { name: 'Budget plan', exact: true });

  await todaySummary.getByRole('link', { name: 'Budgets', exact: true }).click();

  await expect(budgetHeading).toBeFocused();

  await expect(budgetHeading).toBeInViewport();

  await todaySummary.getByRole('link', { name: 'All movements', exact: true }).press('Enter');

  const history = movements.getByRole('heading', { name: 'Movement history' });

  await expect(history).toBeFocused();

  await expect(history).toBeInViewport();

  await page.keyboard.press('Tab');

  await expect(filters).toBeFocused();

  await page.goBack();

  await expect(budgetHeading).toBeFocused();

  await expect(budgetHeading).toBeInViewport();

  await kind.selectOption('transfer');

  await destination.selectOption({ label: 'Savings (MXN)' });

  await add('25', 'Synthetic transfer');

  await expect(kind).toHaveValue('transfer');

  await expect(source.locator('option:checked')).toHaveText('Checking MX (MXN)');

  await expect(destination.locator('option:checked')).toHaveText('Savings (MXN)');

  await expect(movementDate).toHaveValue(today);

  await expect(checking).toContainText('MXN 63.00');

  await expect(savings).toContainText('MXN 25.00');

  const expense = rows.filter({ hasText: 'Synthetic books' });

  await expense.getByRole('button', { name: 'Edit', exact: true }).click();

  await expect(movements.getByRole('heading', { name: 'Edit movement' })).toBeFocused();

  await movements.getByRole('textbox', { name: 'Amount', exact: true }).fill('18');

  await movements.getByRole('button', { name: 'Save changes', exact: true }).click();

  await expect(expense).toBeFocused();

  await expect(movements.getByRole('heading', { name: 'Edit movement' })).toHaveCount(0);

  await expect(page.getByRole('dialog')).toHaveCount(0);

  await expect(checking).toContainText('MXN 57.00');

  await synced();

  await expense.getByText('Revision history').click();

  await expect(expense.getByText('Current revision 1')).toBeVisible();

  await expect(expense.getByText('Revision 0', { exact: true })).toBeVisible();

  await expect(expense.getByText('MXN 12.00', { exact: true })).toBeVisible();

  const transfer = rows.filter({ hasText: 'Synthetic transfer' });
  const voidButton = transfer.getByRole('button', { name: 'Void transaction', exact: true });

  await voidButton.focus();

  await voidButton.press('Enter');

  const voidDialog = page.getByRole('dialog', { name: 'Void movement?' });

  await expect(voidDialog.getByText('Amount: MXN 25.00')).toBeVisible();

  const cancelVoid = voidDialog.getByRole('button', { name: 'Cancel' });

  await expect(cancelVoid).toBeFocused();

  await page.keyboard.press('Shift+Tab');

  await expect(voidDialog.getByRole('button', { name: 'Void movement', exact: true })).toBeFocused();

  await page.keyboard.press('Tab');

  await expect(cancelVoid).toBeFocused();

  await page.keyboard.press('Escape');

  await expect(voidDialog).toBeHidden();

  await expect(voidButton).toBeFocused();

  await expect(savings).toContainText('MXN 25.00');

  await voidButton.click();

  await voidDialog.getByRole('button', { name: 'Void movement', exact: true }).click();

  await expect(transfer).toBeFocused();

  await expect(transfer.getByText('Void', { exact: true })).toBeVisible();

  await expect(checking).toContainText('MXN 82.00');

  await expect(savings).toContainText('MXN 0.00');

  await synced();

  await savings.getByRole('button', { name: 'Archive Savings' }).click();

  const archiveDialog = page.getByRole('dialog', { name: 'Archive account?' });

  await expect(archiveDialog.getByText('Savings · MXN 0.00')).toBeVisible();

  await archiveDialog.getByRole('button', { name: 'Archive account', exact: true }).click();

  await expect(savings).toBeFocused();

  await expect(savings.getByText('Archived', { exact: true })).toBeVisible();

  await expect(savings).toContainText('MXN 0.00');

  await expect(movements.getByLabel('Source account').locator('option', { hasText: 'Savings' })).toHaveCount(0);

  await movements.getByLabel('Movement type').first().selectOption('transfer');

  await expect(movements.getByLabel('Destination account').locator('option', { hasText: 'Savings' })).toHaveCount(0);

  await synced();

  await kind.selectOption('expense');

  await movementDate.fill('2025-06-15');

  await add('5', 'Synthetic groceries', 'Groceries');

  await expect(checking).toContainText('MXN 77.00');

  await movements.getByLabel('Month', { exact: true }).selectOption(today.slice(0, 7));

  await movements.getByLabel('Category', { exact: true }).last().selectOption('Books');

  await expect(rows).toHaveCount(1);

  await expect(expense).toBeVisible();

  await movements.getByText('Balance breakdown').click();

  const breakdown = movements.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Checking MX' }) });

  await expect(breakdown.locator('dt').nth(0)).toHaveText('Starting balance');

  await expect(breakdown.locator('dd').nth(0)).toHaveText('MXN 95.00');

  await expect(breakdown.locator('dt').nth(1)).toHaveText('Net change');

  await expect(breakdown.locator('dd').nth(1)).toHaveText('-MXN 18.00');

  await expect(breakdown.locator('dt').nth(2)).toHaveText('Ending balance');

  await expect(breakdown.locator('dd').nth(2)).toHaveText('MXN 77.00');

  await expect(breakdown.locator('dt').nth(3)).toHaveText('From matching movements');

  await expect(breakdown.locator('dd').nth(3)).toHaveText('-MXN 18.00');

  await movements.getByLabel('Month', { exact: true }).selectOption('2025-06');

  await expect(rows.getByText('No movements match these filters.')).toBeVisible();

  const month = movements.getByLabel('Month', { exact: true });

  await expect(month).toHaveAccessibleDescription('This also changes the closing balances shown for your accounts.');

  await movements.getByRole('button', { name: 'Clear filters' }).click();

  await expect(month).toHaveValue('');

  await expect(movements.getByLabel('Category', { exact: true }).last()).toHaveValue('');

  await expect(rows).toHaveCount(3);

  await month.selectOption('2025-06');

  await movements.getByLabel('Category', { exact: true }).last().selectOption('Groceries');

  await expect(rows).toHaveCount(1);

  await expect(rows.getByText('Synthetic groceries')).toBeVisible();

  await expect(checking).toContainText('MXN 95.00');

  const groceries = rows.filter({ hasText: 'Synthetic groceries' });

  await groceries.getByRole('button', { name: 'Edit', exact: true }).click();

  await expect(movements.getByRole('heading', { name: 'Edit movement' })).toBeFocused();

  const amount = movements.getByRole('textbox', { name: 'Amount', exact: true });
  const save = movements.getByRole('button', { name: 'Save changes', exact: true });
  const editDialog = page.getByRole('dialog', { name: 'Confirm movement edit' });

  await amount.fill('6');

  await save.click();

  await expect(editDialog.getByText('Amount: MXN 5.00 → MXN 6.00')).toBeVisible();

  await editDialog.getByRole('button', { name: 'Cancel' }).click();

  await expect(editDialog).toBeHidden();

  await expect(amount).toHaveValue('6');

  await expect(checking).toContainText('MXN 95.00');

  await save.click();

  await editDialog.getByRole('button', { name: 'Save changes' }).click();

  await expect(groceries).toBeFocused();

  await expect(checking).toContainText('MXN 94.00');
});
