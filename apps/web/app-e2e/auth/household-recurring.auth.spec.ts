import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { beginMovement, personalTopic, createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });

test(
  'records a due recurring expense and reviews a shared personal expense before saving',
  { tag: ['@household', '@personal'] },
  async ({ page }) => {
    test.setTimeout(180_000);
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

    await page.goto('/en/personal');

    await setupPersonalVault(page, 'pin', personalPin);

    await navigate('Household');

    await page.getByRole('button', { name: 'Create Household' }).click();

    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await page.getByLabel('Your PIN', { exact: true }).fill(householdPin);

    await page.getByLabel('Repeat your PIN', { exact: true }).fill(householdPin);

    await page.getByRole('button', { name: 'Create PIN' }).click();

    await page.getByLabel('Display name').fill(owner);

    await page.getByLabel('Household currency').selectOption('MXN');

    await page.getByRole('button', { name: 'Save household details' }).click();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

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

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await due.getByRole('button', { name: 'Review expense' }).click();

    const review = due.getByRole('form', { name: 'Record recurring expense?' });

    await expect(review.getByText('MXN 24.50')).toBeVisible();

    await expect(review.getByText(`${month}-08`)).toBeVisible();

    await expect(review.getByText(owner)).toBeVisible();

    await expect(activity.getByText(recurring, { exact: false })).toHaveCount(0);

    await review.getByRole('button', { name: 'Record expense' }).click();

    await expect(due.getByText(recurring, { exact: false })).toHaveCount(0);

    await expect(activity.getByText(recurring, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.getByRole('button', { name: 'Lock household vault' }).click();

    await navigate('Personal');

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const movements = page.locator('app-personal-movements');
    const date = new Date().toISOString().slice(0, 10);

    await beginMovement(page, 'Expense');

    await movements.getByText('Change note, account or date', { exact: true }).click();

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

    await movements.getByLabel('Date', { exact: true }).fill(date);

    await movements.getByLabel('Amount', { exact: true }).fill('16.75');

    await movements.getByLabel('Note', { exact: true }).fill(movement);

    await movements.getByRole('button', { name: 'Save movement' }).click();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await personalTopic(page, 'movements');

    const row = movements
      .getByRole('list', { name: 'Movement list' })
      .getByRole('listitem')
      .filter({ hasText: movement });

    await waitForRequestWindow();

    await row.getByRole('link').click();

    await movements.getByRole('button', { name: 'Share with household' }).click();

    await expect(page.getByRole('heading', { name: 'Household', exact: true })).toBeVisible();

    expect(new URL(page.url()).search).toBe('');
    const historyHasMovement = await page.evaluate(() =>
      JSON.stringify(history.state).includes('Synthetic personal groceries'),
    );

    expect(historyHasMovement).toBe(false);

    await page.getByLabel('Your PIN', { exact: true }).fill(householdPin);

    const share = page.locator('app-household-copy-form');

    await expect(share.getByRole('heading', { name: 'Share with household', exact: true })).toBeVisible({
      timeout: 20_000,
    });

    const displayDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' }).format(
      new Date(date),
    );

    await expect(share.getByText(`${movement} · ${displayDate} · MXN 16.75`, { exact: true })).toBeVisible();

    await expect(share.getByRole('combobox', { name: 'Share as' })).toHaveValue('expense');

    await share.getByRole('combobox', { name: 'Share as' }).selectOption('contribution');

    await expect(page.getByText(account, { exact: false })).toHaveCount(0);

    await share.getByRole('button', { name: 'Share this expense' }).click();

    await expect(page).toHaveURL(/\/personal$/, { timeout: 20_000 });

    await personalTopic(page, 'movements');

    await row.getByRole('link').click();

    await expect(movements).toContainText('Already in your household', { timeout: 20_000 });

    await expect(movements).toContainText('Transfer');

    await expect(movements.getByRole('button', { name: 'Share with household' })).toHaveCount(0);

    await navigate('Household');

    await expect(activity.getByText(`Contribution · ${movement}`, { exact: true })).toBeVisible();

    await expect(activity.getByRole('listitem').filter({ hasText: movement })).toContainText(owner);

    await expect(vaultSync(page)).toHaveText('Your data is synced');
  },
);
