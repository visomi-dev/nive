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

  const link = page.locator('app-personal-index').getByRole('link', { name: 'Charts', exact: true });

  await link.click();

  await expect(page).toHaveURL(/\/personal\/charts$/);

  await page.goBack();

  await expect(link).toBeVisible();

  await link.click();

  await checkChartJourney(page, previous, 'Books', 'Bicycle', pin);
});
