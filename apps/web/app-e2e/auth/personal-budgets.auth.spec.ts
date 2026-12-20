import { expect, signup, test } from './support/fixtures';
import { createLedgerAccount, setupPersonalVault, vaultSync } from './support/ledger';

function halfMonthDates(now: Date) {
  const secondHalf = now.getUTCDate() >= 16;
  const date = (offset: number, day: number) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, day));
  const currentStart = date(0, secondHalf ? 16 : 1);
  const currentEnd = secondHalf ? date(1, 0) : date(0, 15);
  const previousStart = secondHalf ? date(0, 1) : date(-1, 16);
  const previousEnd = date(0, secondHalf ? 15 : 0);
  const format = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
  const range = (start: Date, end: Date) => `${format.format(start)} to ${format.format(end)}`;

  return {
    current: range(currentStart, currentEnd),
    previous: range(previousStart, previousEnd),
    expenseDate: previousEnd.toISOString().slice(0, 10),
  };
}

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });

test(
  'budgets by half-month and carries the reviewed balance into the next period',
  { tag: '@personal' },
  async ({ page }) => {
    await signup(page);

    await page.locator('nav[appUI="navbar"]').getByRole('button', { name: 'Menu', exact: true }).click();

    await page.locator('#mobile-navigation').getByRole('link', { name: 'Personal finances', exact: true }).click();

    const vaultPin = '048261';

    await setupPersonalVault(page, 'pin', vaultPin);

    await createLedgerAccount(page, 'Synthetic cash');

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const budgets = page.getByRole('region', { name: 'Budget plan' });
    const movements = page.getByRole('region', { name: 'Movements' });
    const movementList = movements.getByRole('list', { name: 'Movement list' });
    const amounts = budgets.getByRole('list', { name: 'Budget lines' }).getByRole('listitem').locator('dd');
    const pending = budgets.getByRole('region', { name: 'Review what to carry over' });
    const saveBudget = async (amount: string) => {
      await budgets.getByLabel('Budget account', { exact: true }).selectOption({ label: 'Synthetic cash (MXN)' });

      await budgets.getByLabel('Budget category', { exact: true }).fill('Books');

      await budgets.getByLabel('Planned amount', { exact: true }).fill(amount);

      await budgets.getByRole('button', { name: 'Save budget', exact: true }).click();

      await expect(budgets.getByRole('status')).toHaveText('Budget saved.');

      await expect(vaultSync(page)).toHaveText('Your data is synced');
    };

    // Freeze near the fixture server's clock so signed vault operations stay within their validity window.
    const now = new Date();
    const { current, previous, expenseDate } = halfMonthDates(now);

    await page.clock.setFixedTime(now);

    await budgets.getByLabel('How often').selectOption('biweekly');

    await expect(budgets.getByText(current, { exact: true })).toBeVisible();

    await saveBudget('25');

    await expect(amounts).toHaveText(['MXN 25.00', 'MXN 0.00', 'MXN 0.00', 'MXN 25.00']);

    await expect(pending).toHaveCount(0);

    await budgets.getByRole('button', { name: 'Previous period', exact: true }).click();

    await expect(budgets.getByText(previous, { exact: true })).toBeVisible();

    await saveBudget('100');

    await expect(amounts).toHaveText(['MXN 100.00', 'MXN 0.00', 'MXN 0.00', 'MXN 100.00']);

    await expect(movementList.getByText('No movements yet.', { exact: true })).toBeVisible();

    await movements.getByLabel('Movement type', { exact: true }).first().selectOption('expense');

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: 'Synthetic cash (MXN)' });

    await movements.getByLabel('Date', { exact: true }).fill(expenseDate);

    await movements.getByLabel('Amount', { exact: true }).fill('40');

    await movements.getByRole('textbox', { name: 'Category', exact: true }).fill('Books');

    await movements.getByLabel('Note', { exact: true }).fill('Synthetic book expense');

    await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(movementList.locator(':scope > li')).toHaveCount(1);

    await expect(movementList.getByText('Synthetic book expense')).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await expect(amounts).toHaveText(['MXN 100.00', 'MXN 40.00', 'MXN 0.00', 'MXN 60.00']);

    const calculation =
      'planned MXN 100.00 plus incoming carryover MXN 0.00 minus spent MXN 40.00 equals MXN 60.00 carried to';

    await expect(pending.getByText(calculation)).toBeVisible();

    await pending.getByRole('button', { name: 'Dismiss carryover', exact: true }).click();

    await expect(pending.getByText(calculation)).toHaveCount(0);

    await budgets.getByRole('button', { name: 'Next period', exact: true }).click();

    await expect(amounts).toHaveText(['MXN 25.00', 'MXN 0.00', 'MXN 0.00', 'MXN 25.00']);

    await pending.getByRole('button', { name: 'Show dismissed carryovers', exact: true }).click();

    const approve = pending.getByRole('button', { name: 'Approve carryover', exact: true });

    await approve.focus();

    await approve.press('Enter');

    const confirmation = page.getByRole('dialog', { name: 'Approve carryover?' });

    await expect(confirmation.getByText(calculation)).toBeVisible();

    await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(confirmation).toBeHidden();

    await expect(amounts).toHaveText(['MXN 25.00', 'MXN 0.00', 'MXN 0.00', 'MXN 25.00']);

    await approve.click();

    await confirmation.getByRole('button', { name: 'Apply carryover', exact: true }).click();

    await expect(budgets.getByRole('status')).toHaveText('Carryover applied.');

    await expect(budgets.getByRole('heading', { name: 'Budget plan', exact: true })).toBeFocused();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await expect(pending).toHaveCount(0);

    await expect(amounts).toHaveText(['MXN 25.00', 'MXN 0.00', 'MXN 60.00', 'MXN 85.00']);

    const today = page.getByRole('region', { name: 'Today', exact: true });

    await expect(today.getByRole('region', { name: 'Net recorded balance' }).getByText('-MXN 40.00')).toBeVisible();

    await expect(today.getByRole('region', { name: 'What’s left by category' }).getByText('MXN 85.00')).toBeVisible();

    await expect(
      today.getByRole('region', { name: 'Recent movements' }).getByText('Synthetic book expense'),
    ).toBeVisible();

    await expect(budgets.getByText(calculation)).toBeVisible();

    await expect(movementList.locator(':scope > li')).toHaveCount(1);

    await budgets.getByRole('button', { name: 'Edit budget', exact: true }).click();

    const planned = budgets.getByLabel('Planned amount', { exact: true });

    await expect(planned).toBeFocused();

    await expect(planned).toHaveValue('25.00');

    await planned.fill('30');

    await budgets.getByRole('button', { name: 'Save budget', exact: true }).click();

    await expect(budgets.getByRole('status')).toHaveText('Budget saved.');

    await expect(amounts).toHaveText(['MXN 30.00', 'MXN 0.00', 'MXN 60.00', 'MXN 90.00']);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await test.step('Reopen the vault and verify the saved budgets and movement', async () => {
      await page.reload();

      const vault = page.getByRole('region', { name: 'Vault', exact: true });
      const pin = vault.getByLabel('Local unlock PIN', { exact: true });

      await expect(pin).toBeVisible();

      await expect(budgets).toBeHidden();

      await expect(movements).toBeHidden();

      await pin.fill(vaultPin);

      await vault.getByRole('button', { name: 'Open with PIN', exact: true }).click();

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      const budgetLine = budgets.getByRole('list', { name: 'Budget lines' }).getByRole('listitem');

      await expect(budgets.getByText(current, { exact: true })).toBeVisible();

      await expect(budgetLine.getByRole('heading', { name: 'Books', exact: true })).toBeVisible();

      await expect(budgetLine.getByText('Synthetic cash (MXN)', { exact: true })).toBeVisible();

      await expect(amounts).toHaveText(['MXN 30.00', 'MXN 0.00', 'MXN 60.00', 'MXN 90.00']);

      await expect(budgetLine.getByText(calculation)).toBeVisible();

      const movement = movementList.getByRole('listitem');

      await expect(movement).toHaveCount(1);

      await expect(movement.getByText('Synthetic book expense', { exact: true })).toBeVisible();

      await expect(movement.getByText('MXN 40.00', { exact: true })).toBeVisible();

      await budgets.getByRole('button', { name: 'Previous period', exact: true }).click();

      await expect(budgets.getByText(previous, { exact: true })).toBeVisible();

      await expect(budgetLine.getByRole('heading', { name: 'Books', exact: true })).toBeVisible();

      await expect(budgetLine.getByText('Synthetic cash (MXN)', { exact: true })).toBeVisible();

      await expect(amounts).toHaveText(['MXN 100.00', 'MXN 40.00', 'MXN 0.00', 'MXN 60.00']);

      await expect(budgetLine.getByText('Approved for the next period', { exact: true })).toBeVisible();

      await expect(pending).toHaveCount(0);
    });
  },
);
