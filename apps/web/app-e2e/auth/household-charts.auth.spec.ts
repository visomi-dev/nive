import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold, householdHome, householdPin } from './support/household';
import { setupPersonalVault } from './support/ledger';
import {
  addChartHouseholdExpense,
  chartMonths,
  chartsTimezone,
  chartsViewport,
  checkChartJourney,
  installChartsAudit,
} from './support/spending-charts';

test.use({ viewport: chartsViewport, timezoneId: chartsTimezone, reducedMotion: 'reduce' });

test('opens Household charts, selects a month and reopens the chart', { tag: '@household' }, async ({ page }) => {
  test.slow();
  const { current, previous } = chartMonths();

  await installChartsAudit(page);

  await signup(page);

  await waitForRequestWindow(30);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', '072461');

  await householdHome(page);

  await waitForRequestWindow(28);

  await createHousehold(page, { name: 'Sample Household', owner: 'Lucía' });

  await addChartHouseholdExpense(page, `${current}-01`, 'Groceries', '50');

  await addChartHouseholdExpense(page, `${previous}-01`, 'Utilities', '30');

  const link = page.getByRole('link', { name: 'Charts', exact: true });

  await link.click();

  await expect(page).toHaveURL(/\/household\/expenses\/charts$/);

  await page.goBack();

  await expect(link).toBeVisible();

  await page.getByRole('link', { name: 'Months', exact: true }).click();

  await link.click();

  await checkChartJourney(page, previous, 'Groceries', 'Utilities', householdPin);
});
