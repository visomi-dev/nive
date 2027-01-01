import type { Page } from '@playwright/test';

import { merchantShortcut } from './support/merchant-options';
import { moreOptionsTrigger, openOverviewShortcuts } from './support/more-options';
import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold, householdHome, householdPin, openHousehold } from './support/household';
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

  await installHouseholdAudit(page);

  await signup(page);

  await waitForRequestWindow(30);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', '072461');

  await householdHome(page);

  await waitForRequestWindow(28);

  await createHousehold(page, { name: 'Sample Household', owner: 'Lucía' });

  await addChartHouseholdExpense(page, `${current}-01`, 'Groceries', '50');

  await addChartHouseholdExpense(page, `${previous}-01`, 'Utilities', '30');

  const overviewMenu = await openOverviewShortcuts(page, 'household');

  const link = overviewMenu.getByRole('link', { name: 'Charts', exact: true });

  await link.click();

  await expect(page).toHaveURL(/\/household\/expenses\/charts$/);

  await page.goBack();

  await expect(moreOptionsTrigger(page, 'Household shortcuts')).toBeVisible();

  await verifyShortcuts(page);

  const toggle = page.locator('#household-overview-months-toggle');
  const list = page.locator('#household-overview-months');

  await toggle.press('Enter');

  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  await expect(list).toBeVisible();

  await auditHousehold(page);

  const earlierMonth = list.getByRole('button').filter({ hasText: '$30' });

  await earlierMonth.press('Space');

  await expect(list).toBeHidden();

  await expect(toggle).toBeFocused();

  await expect(page.locator('[data-household-spent]')).toHaveText('$30');

  await toggle.press('Enter');

  await expect(earlierMonth).toHaveAttribute('aria-current', 'date');

  await earlierMonth.press('Escape');

  await expect(list).toBeHidden();

  await expect(toggle).toBeFocused();

  await waitForRequestWindow(24);

  await page.goto('/app/en/household/expenses/months');

  await openHousehold(page, householdPin);

  await expect(page.locator('#household-expense-months-toggle')).toHaveAttribute('aria-expanded', 'true');

  await expect(page.locator('#household-expense-months')).toBeVisible();

  await auditHousehold(page);

  await page.getByRole('main').getByRole('link', { name: 'Household', exact: true }).click();

  await openOverviewShortcuts(page, 'household');

  await link.click();

  await checkChartJourney(page, previous, 'Groceries', 'Utilities', householdPin);
});

async function installHouseholdAudit(page: Page) {
  const path = process.env['HOUSEHOLD_AXE_SCRIPT'];

  if (path) {
    await page.context().addInitScript({ path });
  }
}

async function verifyShortcuts(page: Page) {
  await page.setViewportSize({ width: 320, height: 700 });

  const overviewMenu = await openOverviewShortcuts(page, 'household');

  const shortcuts = overviewMenu.getByRole('link');

  await expect(shortcuts).toHaveText(['Shopping', 'Charts', 'Recurring', 'Settings', ...merchantShortcut.labels]);

  await expect
    .poll(() => page.locator('[data-slot="page-scroll"]').evaluate((scroll) => scroll.scrollWidth - scroll.clientWidth))
    .toBe(0);

  for (const [index, path] of [
    'purchases',
    'expenses/charts',
    'expenses/recurring',
    'settings',
    ...merchantShortcut.paths,
  ].entries()) {
    const shortcut = shortcuts.nth(index);

    await expect(shortcut).toHaveAttribute('href', `/app/en/household/${path}`);

    const box = await shortcut.boundingBox();

    expect(box?.height).toBeGreaterThanOrEqual(44);
    expect(box?.width).toBeGreaterThanOrEqual(44);
  }

  await page.keyboard.press('Escape');

  await page.setViewportSize(chartsViewport);
}

async function auditHousehold(page: Page) {
  if (!process.env['HOUSEHOLD_AXE_SCRIPT']) {
    return;
  }

  const failures = await page.evaluate(async () => {
    const browser = globalThis as unknown as {
      axe: { run: (selector: string) => Promise<{ violations: { id: string; nodes: { target: unknown }[] }[] }> };
    };
    const result = await browser.axe.run('app-household-ledger-view');

    return result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }));
  });

  expect(failures).toEqual([]);
}
