import { expect, saveRecoveryKey, signup, test } from './support/fixtures';
import { createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });

test(
  'records a due recurring expense and reviews a shared personal expense before saving',
  { tag: ['@household', '@personal'] },
  async ({ page }) => {
    test.setTimeout(120_000);
    const householdPin = '048261';
    const personalPin = '072461';
    const owner = 'Synthetic owner';
    const recurring = 'Synthetic internet';
    const account = 'Synthetic personal cash';
    const movement = 'Synthetic personal groceries';
    const month = '2026-02';
    const navigate = (name: string) =>
      page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name, exact: true }).click();

    await signup(page);

    await navigate('Personal');

    await setupPersonalVault(page, 'pin', personalPin);

    await navigate('Household');

    await page.getByRole('button', { name: 'Create household vault' }).click();

    await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(householdPin);

    await page.getByLabel('Confirm your new PIN', { exact: true }).fill(householdPin);

    await page.getByRole('button', { name: 'Set up with PIN' }).click();

    await saveRecoveryKey(page);

    await page.getByLabel('Display name').fill(owner);

    await page.getByLabel('Household currency').selectOption('MXN');

    await page.getByRole('button', { name: 'Save household details' }).click();

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await page.getByLabel('Month', { exact: true }).fill(month);

    const activity = page.getByRole('region', { name: 'Expenses and contributions' });
    const recurringExpenses = page.getByRole('region', { name: 'Recurring expenses' });

    await recurringExpenses.getByRole('button', { name: 'Add recurring expense' }).click();

    const template = recurringExpenses.getByRole('form', { name: 'New recurring expense' });

    await template.getByLabel('Description').fill(recurring);

    await template.getByLabel('Amount').fill('24.50');

    await template.getByLabel('Day of month (1–28)').fill('8');

    await template.getByRole('button', { name: 'Save recurring expense' }).click();

    const due = recurringExpenses.getByRole('region', { name: 'Due this month' });

    await expect(due.getByText(recurring, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await due.getByRole('button', { name: 'Review expense' }).click();

    const review = due.getByRole('form', { name: 'Record recurring expense?' });

    await expect(review.getByText('MXN 24.50')).toBeVisible();

    await expect(review.getByText(`${month}-08`)).toBeVisible();

    await expect(review.getByText(owner)).toBeVisible();

    await expect(activity.getByText(recurring, { exact: false })).toHaveCount(0);

    await review.getByRole('button', { name: 'Record expense' }).click();

    await expect(due.getByText(recurring, { exact: false })).toHaveCount(0);

    await expect(activity.getByText(recurring, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await page.getByRole('button', { name: 'Lock household vault' }).click();

    await navigate('Personal');

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Vault synced');

    const movements = page.getByRole('region', { name: 'Movements' });
    const date = new Date().toISOString().slice(0, 10);

    await movements.getByLabel('Movement type', { exact: true }).first().selectOption('expense');

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

    await movements.getByLabel('Date', { exact: true }).fill(date);

    await movements.getByLabel('Amount', { exact: true }).fill('16.75');

    await movements.getByLabel('Note', { exact: true }).fill(movement);

    await movements.getByRole('button', { name: 'Save movement' }).click();

    await expect(vaultSync(page)).toHaveText('Vault synced');

    const row = movements
      .getByRole('list', { name: 'Movement list' })
      .getByRole('listitem')
      .filter({ hasText: movement });

    await row.getByRole('button', { name: 'Share with household' }).click();

    await expect(page.getByRole('heading', { name: 'Household', exact: true })).toBeVisible();

    expect(new URL(page.url()).search).toBe('');
    const historyHasDraft = await page.evaluate(() => Boolean(history.state?.sharedExpense));

    expect(historyHasDraft).toBe(false);

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(householdPin);

    const entry = activity.getByRole('form', { name: 'New expense' });

    await expect(entry.getByLabel('Date')).toHaveValue(date);

    await expect(entry.getByLabel('Amount')).toHaveValue('16.75');

    await expect(entry.getByLabel('Description')).toHaveValue(movement);

    await expect(entry.getByLabel('Paid by').locator('option:checked')).toHaveText(owner);

    await expect(activity.getByText(movement, { exact: false })).toHaveCount(0);

    await expect(page.getByText(account, { exact: false })).toHaveCount(0);

    await entry.getByRole('button', { name: 'Save transaction' }).click();

    await expect(activity.getByText(movement, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Vault synced');
  },
);
