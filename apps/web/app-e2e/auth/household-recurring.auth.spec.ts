import type { Locator, Page } from '@playwright/test';
import { budgetPeriodContaining, nextBudgetPeriod } from '@nive/finance';

import { moreOptionsTrigger, openMoreOptions, openOverviewShortcuts } from './support/more-options';
import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { expectStackedActions } from './support/action-layout';
import { householdSync, openHousehold as unlockHousehold } from './support/household';
import { captureSpanishCopy, finalScreenshots } from './support/household-screenshots';
import {
  beginMovement,
  createLedgerAccount,
  personalTopic,
  setLedgerDay,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';

const recurringTimeout = finalScreenshots ? 360_000 : 240_000;

test.use({ timezoneId: 'UTC', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } });

async function openBackupWhileRosterLoads(page: Page, openHousehold: () => Promise<void>) {
  const roster = '**/domains/private-resources/devices/household';
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(roster, async (route) => {
    const response = await route.fetch();

    expect(response.status()).toBe(200);

    await gate;

    await route.fulfill({ response });
  });

  try {
    await openHousehold();

    const trigger = moreOptionsTrigger(page, 'Household shortcuts');
    const invite = page.getByRole('link', { name: 'Invite someone', exact: true });
    const triggerTop = () => trigger.evaluate((button) => button.getBoundingClientRect().top + window.scrollY);

    await expect(trigger).toBeVisible();

    await page.evaluate(async () => {
      await document.fonts.ready;
    });

    await expect(invite).toHaveCount(0);

    const beforeRoster = await triggerTop();

    // Hydrating invitation permissions must not move the shortcuts trigger.
    release();

    await expect(invite).toBeVisible();

    const afterRoster = await triggerTop();

    expect(afterRoster).toBe(beforeRoster);

    const overviewMenu = await openOverviewShortcuts(page, 'household');

    await overviewMenu.getByRole('link', { name: 'Settings', exact: true }).click();

    await expect(page).toHaveURL('/app/en/household/settings');

    await page.getByRole('link', { name: 'Household backup', exact: true }).click();
  } finally {
    release();

    await page.unroute(roster);
  }
}

async function saveRecurringDuringSync(page: Page, template: Locator) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    '**/sync/pull',
    async (route) => {
      await gate;

      await route.continue();
    },
    { times: 1 },
  );

  try {
    await Promise.all([
      page.waitForRequest('**/sync/pull', householdSync),
      page.evaluate(() => window.dispatchEvent(new Event('pageshow'))),
    ]);

    const save = template.getByRole('button', { name: 'Save recurring expense' });

    await expect(vaultSync(page)).toHaveText('Syncing your data…', householdSync);

    await expect(save).toBeEnabled();

    await save.press('Enter');

    await expect(save).toHaveAttribute('aria-disabled', 'true');
  } finally {
    release();
  }
}

test(
  'records a due recurring expense and reviews a shared personal expense before saving',
  { tag: ['@household', '@personal'] },
  async ({ page }) => {
    test.setTimeout(recurringTimeout);
    const householdPin = '048261';
    const personalPin = '072461';
    const owner = 'Synthetic owner';
    const recurring = 'Synthetic internet';
    const account = 'Synthetic personal cash';
    const movement = 'Synthetic personal groceries';
    const previous = new Date();

    previous.setUTCDate(1);
    previous.setUTCMonth(previous.getUTCMonth() - 1);
    const dueDate = new Date(previous);

    dueDate.setUTCDate(8);
    const dueDateLabel = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(dueDate);
    const monthName = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
      previous,
    );
    const navigate = (name: string) =>
      page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name, exact: true }).click();

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', personalPin);

    await navigate('Household');

    await page.getByRole('button', { name: 'Create Household' }).click();

    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await page.getByLabel('Your PIN', { exact: true }).fill(householdPin);

    await page.getByLabel('Repeat your PIN', { exact: true }).fill(householdPin);

    await page.getByRole('button', { name: 'Create PIN' }).click();

    await page.getByLabel('Your name').fill(owner);

    await page.getByLabel('Currency').selectOption('MXN');

    await page.getByRole('button', { name: 'Create my Household' }).click();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.getByRole('link', { name: 'View all', exact: true }).click();

    await page.getByRole('button', { name: 'Previous month', exact: true }).click();

    await page.getByRole('link', { name: 'Recurring expenses', exact: true }).click();

    await expect(page).toHaveURL('/app/en/household/expenses/recurring');

    await expect(page.locator('app-period-control [aria-live]')).toHaveText(monthName);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

    const activity = page.getByRole('region', { name: 'Expenses and contributions' });
    const recurringExpenses = page.getByRole('region', { name: 'Recurring expenses' });

    await recurringExpenses.getByRole('button', { name: 'Add recurring expense' }).click();

    const template = recurringExpenses.getByRole('form', { name: 'New recurring expense' });

    await template.getByLabel('Description').fill(recurring);

    await template.getByLabel('Amount').fill('24.50');

    await template.getByLabel('Day of month (1–28)').fill('8');

    await expectStackedActions([
      template.locator('button[type=submit]'),
      template.getByRole('button', { name: 'Cancel', exact: true }),
    ]);

    await saveRecurringDuringSync(page, template);

    const due = recurringExpenses.getByRole('region', { name: 'Due this month' });

    await expect(template).toBeHidden(householdSync);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

    const recurringOptions = await openMoreOptions(page);
    const schedule = recurringOptions.getByRole('group', { name: recurring, exact: true });

    await expect(schedule.getByRole('button', { name: 'Pause recurring expense', exact: true })).toBeEnabled();

    await schedule.getByRole('button', { name: 'Edit', exact: true }).click();

    const updateSchedule = recurringExpenses.getByRole('form', { name: 'Edit recurring expense', exact: true });

    await expect(updateSchedule.getByLabel('Description')).toBeFocused();

    await updateSchedule.getByRole('button', { name: 'Cancel', exact: true }).click();

    await expect(due.getByText(recurring, { exact: false })).toBeVisible();

    await due.getByRole('button', { name: 'Review expense' }).click();

    const review = due.getByRole('form', { name: 'Record recurring expense?' });

    await expect(review.getByText('MXN 24.50', { exact: true })).toBeVisible();

    await expect(review.getByText(dueDateLabel, { exact: true })).toBeVisible();

    await expect(review.getByText(owner)).toBeVisible();

    await expectStackedActions([
      review.locator('button[type=submit]'),
      review.getByRole('button', { name: 'Cancel', exact: true }),
    ]);

    // Verify the recurring item is absent from the posted transaction list before committing.
    await page.getByRole('link', { name: 'Expenses and contributions', exact: true }).click();

    await expect(activity.getByText(recurring, { exact: false })).toHaveCount(0);

    await page.getByRole('link', { name: 'Recurring expenses', exact: true }).click();

    await due.getByRole('button', { name: 'Review expense' }).click();

    await review.getByRole('button', { name: 'Record expense' }).click();

    await expect(due.getByText(recurring, { exact: false })).toHaveCount(0);

    await page.getByRole('link', { name: 'Expenses and contributions', exact: true }).click();

    await expect(activity.getByText(recurring, { exact: false })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    // Budget the Personal writes and first sharing review before they can exhaust the current window.
    await waitForRequestWindow();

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

    await expect(movements.getByText('Movement saved.', { exact: true })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await personalTopic(page, 'movements');

    const movementList = page.url();
    const row = movements
      .getByRole('list', { name: 'Movement list' })
      .locator('[data-movement-row]')
      .filter({ hasText: movement });

    await expect(row.getByRole('link')).toBeVisible();

    await openBackupWhileRosterLoads(page, () => navigate('Household'));

    await page.getByRole('button', { name: 'Lock household vault' }).click();

    await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();

    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toHaveCount(0);

    await page.goBack();

    await page.goBack();

    await page.goBack();

    await expect(page).toHaveURL(movementList);

    await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();

    await page.getByLabel('Your PIN', { exact: true }).fill(personalPin);

    await row.getByRole('link').click();

    await expect(page).toHaveURL(/\/en\/personal\/movements\/detail#/);

    const movementDetail = page.url();

    await movements.getByRole('button', { name: 'Share with household' }).click();

    await expect(page).toHaveURL(/\/en\/household\/expenses\/copy#/, householdSync);

    await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible(householdSync);

    const url = new URL(page.url());

    expect(url.pathname).toBe('/app/en/household/expenses/copy');
    expect(url.search).toBe('');
    expect(url.hash).toMatch(/^#[a-f0-9-]{36}$/);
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

    await expect(share.getByText(`${movement} · ${displayDate} · $16.75`, { exact: true })).toBeVisible();

    await expect(share.getByRole('combobox', { name: 'Share as' })).toHaveValue('expense');

    await captureSpanishCopy(page, url, householdPin, personalPin);

    await page.getByRole('link', { name: 'Back to your movement', exact: true }).click();

    await expect(page).toHaveURL(movementDetail);

    // Give saving and verifying the contribution a fresh window after the first review.
    await waitForRequestWindow();

    await movements.getByRole('button', { name: 'Share with household' }).click();

    await expect(page).toHaveURL(url.href);

    await share.getByRole('combobox', { name: 'Share as' }).selectOption('contribution');

    await expect(page.getByText(account, { exact: false })).toHaveCount(0);

    await share.getByRole('button', { name: 'Share this expense' }).click();

    await expect(page).toHaveURL(movementDetail, { timeout: 20_000 });

    await expect(movements).toContainText('Already in your household', { timeout: 20_000 });

    await expect(movements).toContainText('Transfer');

    await expect(movements.getByRole('button', { name: 'Share with household' })).toHaveCount(0);

    await navigate('Household');

    const allExpenses = page.getByRole('link', { name: 'View all', exact: true });

    await expect(allExpenses).toBeVisible(householdSync);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

    await allExpenses.click();

    await expect(page).toHaveURL('/app/en/household/expenses');

    const entry = activity.getByRole('link', { name: new RegExp(movement) });

    await expect(entry).toBeVisible();

    await expect(activity.getByRole('listitem').filter({ hasText: movement })).toContainText(owner);

    await entry.click();

    await expect(page.getByRole('heading', { name: 'Contribution', exact: true })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await waitForRequestWindow();

    await page.goto('/app/en/household');

    await unlockHousehold(page, householdPin);

    const reference = `${new Date().toISOString().slice(0, 7)}-20`;
    const next = nextBudgetPeriod(budgetPeriodContaining('biweekly', reference));
    const nextMonth = next.start.slice(0, 7);

    await setLedgerDay(page, reference);

    const pending = page.getByRole('region', { name: 'To pay' }).getByRole('link', { name: new RegExp(recurring) });

    await expect(pending).toHaveCSS('border-bottom-width', '0px');

    await pending.click();

    await expect(page).toHaveURL(`/app/en/household/expenses/recurring#${nextMonth}`);

    await due.getByRole('button', { name: 'Review expense' }).click();

    await expect(review.locator('time')).toHaveAttribute('datetime', `${nextMonth}-08`);
  },
);
