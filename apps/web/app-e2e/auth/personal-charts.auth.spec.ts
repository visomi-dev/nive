import { merchantShortcut } from './support/merchant-options';
import { openOverviewShortcuts } from './support/more-options';
import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createLedgerAccount, seedLedgerMovement, setupPersonalVault, vaultSync } from './support/ledger';
import {
  chartMonths,
  chartsTimezone,
  chartsViewport,
  checkChartJourney,
  installChartsAudit,
} from './support/spending-charts';

test.use({ viewport: chartsViewport, timezoneId: chartsTimezone, reducedMotion: 'reduce' });

test('opens Personal charts, selects a month and reopens the chart', { tag: '@personal' }, async ({ page }) => {
  test.slow();
  const pin = '072461';
  const account = 'Synthetic cash';
  const { current, previous } = chartMonths();

  await installChartsAudit(page);

  await signup(page);

  await waitForRequestWindow(30);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await createLedgerAccount(page, account);

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  for (const [month, category, amountMinor] of [
    [current, 'Books', '5000'],
    [previous, 'Bicycle', '3000'],
  ]) {
    await seedLedgerMovement(page, account, {
      kind: 'expense',
      date: `${month}-01`,
      amountMinor,
      note: category,
      category,
    });

    await expect(vaultSync(page)).toHaveText('Your data is synced');
  }

  await page.getByRole('link', { name: 'Back to Personal', exact: true }).click();

  const index = page.locator('app-personal-index');
  const month = index.locator('#personal-overview-months-toggle');
  const menu = index.locator('#personal-overview-months');
  const amount = index.locator('[data-personal-spent]');

  await expect(amount).toHaveText('$50');

  await expect(index.locator('.workspace-comparison')).toContainText('$20 more');

  await month.press('Enter');

  await expect(month).toHaveAttribute('aria-expanded', 'true');

  await menu.locator(`time[datetime="${previous}"]`).click();

  await expect(month).toBeFocused();

  await expect(amount).toHaveText('$30');

  await month.press('Enter');

  await month.press('Escape');

  await expect(month).toHaveAttribute('aria-expanded', 'false');

  await expect(month).toBeFocused();

  await page.evaluate(() => document.documentElement.style.setProperty('font-size', '200%'));

  await expect(page.locator('html')).toHaveCSS('font-size', '32px');

  const overviewMenu = await openOverviewShortcuts(index, 'personal');

  const shortcuts = overviewMenu.getByRole('link');

  const labels = ['Budget', 'Goals', 'Debts', 'Charts', 'Shopping', ...merchantShortcut.labels];

  await expect(shortcuts).toHaveText(labels);

  await expect
    .poll(() =>
      shortcuts.evaluateAll((elements) =>
        elements.map((element) => {
          const bounds = element.getBoundingClientRect();

          return (
            bounds.height >= 44 &&
            bounds.width >= 44 &&
            bounds.left >= 0 &&
            bounds.right <= innerWidth &&
            element.scrollWidth <= element.clientWidth
          );
        }),
      ),
    )
    .toEqual(labels.map(() => true));

  await page.keyboard.press('Escape');

  await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));

  await index.getByRole('link', { name: 'View all', exact: true }).click();

  const movementList = page.getByRole('list', { name: 'Movement list' });
  const dayCards = movementList.locator('ul.workspace-list-card');

  await expect(dayCards).toHaveCount(2);

  await expect(dayCards.nth(0).getByText('Books', { exact: true })).toBeVisible();

  await expect(dayCards.nth(1).getByText('Bicycle', { exact: true })).toBeVisible();

  const movementMonth = page.locator('#personal-movement-months-toggle');

  await movementMonth.press('Enter');

  await page.locator(`#personal-movement-months time[datetime="${previous}"]`).click();

  await expect(movementMonth).toBeFocused();

  await expect(dayCards).toHaveCount(1);

  await expect(dayCards.getByText('Bicycle', { exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Back to Personal', exact: true }).click();

  const returnedMenu = await openOverviewShortcuts(index, 'personal');

  const link = returnedMenu.getByRole('link', { name: 'Charts', exact: true });

  await link.click();

  await expect(page).toHaveURL(/\/personal\/charts$/);

  await page.goBack();

  await openOverviewShortcuts(index, 'personal');

  await expect(link).toBeVisible();

  await link.click();

  await checkChartJourney(page, previous, 'Books', 'Bicycle', pin);
});
