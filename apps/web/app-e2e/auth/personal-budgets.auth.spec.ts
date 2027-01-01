import { openMoreOptions } from './support/more-options';
import { expect, signup, test } from './support/fixtures';
import { beginMovement, createLedgerAccount, personalTopic, setupPersonalVault, vaultSync } from './support/ledger';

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

    await page.goto('/app/en/personal');

    const vaultPin = '048261';

    await setupPersonalVault(page, 'pin', vaultPin);

    await createLedgerAccount(page, 'Synthetic cash');

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const budgets = page.locator('app-personal-budgets');
    const movements = page.locator('app-personal-movements');
    const movementList = movements.getByRole('list', { name: 'Movement list' });
    const amounts = budgets.getByRole('list', { name: 'Budget lines' }).getByRole('listitem').locator('dd');
    const pending = budgets.locator(':scope > section > section[aria-labelledby="personal-budgets"]');
    const openBudget = () => personalTopic(page, 'budget');
    const openBooks = async () => {
      await openBudget();

      await budgets.getByRole('link', { name: /Books/ }).click();
    };
    const openCarryover = async () => {
      await openBudget();

      await budgets.getByRole('link', { name: 'Review what to carry over', exact: true }).click();
    };
    const saveBudget = async (amount: string) => {
      await openBudget();

      await budgets.getByRole('link', { name: 'Create budget', exact: true }).click();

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

    await personalTopic(page, 'budget');

    const frequency = await openMoreOptions(budgets);

    await frequency.getByText('Change frequency', { exact: true }).click();

    await frequency.getByLabel('How often').selectOption('biweekly');

    await expect(budgets.getByText(current, { exact: true })).toBeVisible();

    await saveBudget('25');

    await openBudget();

    const books = budgets.getByRole('link', { name: /Books/ });

    await expect(books.getByText('$0 of $25', { exact: true })).toBeVisible();

    await expect(books).not.toContainText('Synthetic cash');

    await openBooks();

    await expect(amounts).toHaveText(['$25', '$0']);

    await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$25');

    await expect(pending).toHaveCount(0);

    await openBudget();

    await budgets.getByRole('button', { name: 'Earlier', exact: true }).click();

    await expect(budgets.getByText(previous, { exact: true })).toBeVisible();

    await saveBudget('100');

    await openBooks();

    await expect(amounts).toHaveText(['$100', '$0']);

    await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$100');

    await personalTopic(page, 'movements');

    await expect(movements.getByText('See where your money goes as you add movements.', { exact: true })).toBeVisible();

    await expect(movementList.locator('[data-movement-row]')).toHaveCount(0);

    await beginMovement(page, 'Expense');

    await movements.getByText('Change note, account or date', { exact: true }).click();

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: 'Synthetic cash (MXN)' });

    await movements.getByLabel('Date', { exact: true }).fill(expenseDate);

    await movements.getByLabel('Amount', { exact: true }).fill('40');

    await movements.getByRole('textbox', { name: 'Category', exact: true }).fill('Books');

    await movements.getByLabel('Note', { exact: true }).fill('Synthetic book expense');

    await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

    await personalTopic(page, 'movements');

    await expect(movementList.locator(':scope > li')).toHaveCount(1);

    await expect(movementList.getByText('Synthetic book expense')).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await openBooks();

    await expect(amounts).toHaveText(['$100', '$40']);

    await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$60');

    const calculation = 'planned $100 plus incoming carryover $0 minus spent $40 equals $60 carried to';

    await openCarryover();

    await expect(pending.getByText(calculation)).toBeVisible();

    await pending.getByRole('button', { name: 'Dismiss carryover', exact: true }).click();

    await expect(pending.getByText(calculation)).toHaveCount(0);

    await openBudget();

    await budgets.getByRole('button', { name: 'Later', exact: true }).click();

    await openBooks();

    await expect(amounts).toHaveText(['$25', '$0']);

    await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$25');

    await openCarryover();

    await pending.getByRole('button', { name: 'Show dismissed carryovers', exact: true }).click();

    const approve = pending.getByRole('button', { name: 'Approve carryover', exact: true });

    await approve.focus();

    await approve.press('Enter');

    const confirmation = page.getByRole('dialog', { name: 'Approve carryover?' });

    await expect(
      confirmation.getByText(
        'planned MXN 100 plus incoming carryover MXN 0 minus spent MXN 40 equals MXN 60 carried to',
      ),
    ).toBeVisible();

    await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(confirmation).toBeHidden();

    await openBooks();

    await expect(amounts).toHaveText(['$25', '$0']);

    await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$25');

    await openCarryover();

    await approve.click();

    await confirmation.getByRole('button', { name: 'Apply carryover', exact: true }).click();

    await expect(budgets.getByRole('status')).toHaveText('Carryover applied.');

    await expect(budgets.getByRole('heading', { name: 'Review what to carry over', exact: true })).toBeFocused();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await expect(pending).toHaveCount(0);

    await openBooks();

    await expect(amounts).toHaveText(['$25', '$0', '$60']);

    await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$85');

    await expect(budgets.getByText(calculation)).toBeVisible();

    await personalTopic(page, 'accounts');

    const accounts = page.getByRole('region', { name: 'Accounts', exact: true });

    await expect(accounts.getByRole('link', { name: /Synthetic cash/ })).toContainText('No balance yet');

    const breakdown = accounts.locator('details').filter({ has: page.getByText('Balance breakdown', { exact: true }) });

    await breakdown.locator('summary').click();

    const cash = breakdown.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Synthetic cash' }) });

    await expect(cash.locator('dd').nth(2)).toHaveText('-$40');

    await openBudget();

    await expect(budgets.getByRole('link', { name: /Books/ })).toContainText('$85');

    await personalTopic(page, 'movements');

    await expect(movementList.locator('[data-movement-row]')).toHaveCount(1);

    await expect(movementList.getByText('Synthetic book expense')).toBeVisible();

    await openBooks();

    const budgetOptions = await openMoreOptions(budgets);

    await budgetOptions.getByRole('button', { name: 'Edit budget', exact: true }).click();

    const planned = budgets.getByLabel('Planned amount', { exact: true });

    await expect(planned).toBeFocused();

    await expect(planned).toHaveValue('25.00');

    await planned.fill('30');

    await budgets.getByRole('button', { name: 'Save budget', exact: true }).click();

    await expect(budgets.getByRole('status')).toHaveText('Budget saved.');

    await expect(amounts).toHaveText(['$30', '$0', '$60']);

    await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$90');

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await test.step('Reopen the vault and verify the saved budgets and movement', async () => {
      await page.reload();

      const pin = page.getByRole('region', { name: 'Welcome back' }).getByLabel('Your PIN', { exact: true });

      await expect(pin).toBeVisible();

      await expect(budgets).toBeHidden();

      await expect(movements).toBeHidden();

      await pin.fill(vaultPin);

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      const budgetLine = budgets.getByRole('list', { name: 'Budget lines' }).getByRole('listitem');

      await expect(budgets.getByText(current, { exact: true })).toBeVisible();

      await expect(budgets.getByRole('heading', { name: 'Books', exact: true })).toBeVisible();

      await expect(budgetLine.getByText('Synthetic cash', { exact: true })).toHaveCount(0);

      await expect(amounts).toHaveText(['$30', '$0', '$60']);

      await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$90');

      await expect(budgetLine.getByText(calculation)).toBeVisible();

      await personalTopic(page, 'movements');

      const movement = movementList.locator('[data-movement-row]');

      await expect(movement).toHaveCount(1);

      await expect(movement.getByText('Synthetic book expense', { exact: true })).toBeVisible();

      await movement.getByRole('link').click();

      await expect(movements.getByText('$40', { exact: true })).toBeVisible();

      await openBudget();

      await budgets.getByRole('button', { name: 'Earlier', exact: true }).click();

      await expect(budgets.getByText(previous, { exact: true })).toBeVisible();

      await openBooks();

      await expect(budgets.getByRole('heading', { name: 'Books', exact: true })).toBeVisible();

      await expect(budgetLine.getByText('Synthetic cash', { exact: true })).toHaveCount(0);

      await expect(amounts).toHaveText(['$100', '$40']);

      await expect(budgets.locator('.workspace-summary-amount')).toHaveText('$60');

      await expect(budgetLine.getByText('Approved for the next period', { exact: true })).toBeVisible();

      await expect(pending).toHaveCount(0);
    });
  },
);
