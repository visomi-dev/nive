import { shiftSpendingMonth } from '@nive/finance';
import type { Page } from '@playwright/test';

import { expect, waitForRequestWindow } from './fixtures';
import { householdHome, householdSync } from './household';
import { vaultSync } from './ledger';

export const chartsViewport = { width: 320, height: 700 };
export const chartsTimezone = 'America/Mexico_City';

export function chartMonths() {
  const current = new Intl.DateTimeFormat('sv-SE', {
    month: '2-digit',
    year: 'numeric',
    timeZone: chartsTimezone,
  }).format(new Date());

  return { current, previous: shiftSpendingMonth(current, -1) };
}

export async function addChartHouseholdExpense(
  page: Page,
  date: string,
  group: string,
  amount: string,
  description = `${group} expense`,
) {
  await page.getByRole('link', { name: 'Add expense', exact: true }).click();

  await page.getByLabel('Date', { exact: true }).fill(date);

  await page.getByLabel('Amount', { exact: true }).fill(amount);

  await page.getByLabel('Description', { exact: true }).fill(description);

  await page.getByLabel('Group (optional)', { exact: true }).fill(group);

  const save = page.getByRole('button', { name: 'Save transaction', exact: true });

  await save.click();

  await expect(save).toBeHidden(householdSync);

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

  await householdHome(page);
}

export async function checkChartJourney(
  page: Page,
  previous: string,
  currentGroup: string,
  previousGroup: string,
  pin: string,
) {
  const charts = page.locator('app-spending-charts');
  const total = charts.locator('[data-chart-total]');
  const current = charts.locator('button[aria-pressed="true"]');
  const groups = charts.locator('#chart-groups');
  const previousName = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${previous}-01T00:00:00Z`),
  );
  const old = charts.getByRole('button', { name: `${previousName}, $30`, exact: true });

  await expect(charts.getByRole('heading', { name: 'Charts', level: 1 })).toBeVisible();

  await expect(total).toHaveText('$50');

  await expect(charts.locator('.chart-scale')).toHaveText('$50');

  await expect(groups).toContainText(currentGroup);

  await expect(current).toHaveAttribute('aria-pressed', 'true');

  const main = page.locator('main[data-slot="page-scroll"]');

  await expect.poll(() => main.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);

  await expect
    .poll(() =>
      charts
        .locator('.month-column')
        .evaluateAll((buttons) => buttons.every((button) => button.clientWidth >= 44 && button.clientHeight >= 44)),
    )
    .toBe(true);

  await old.focus();

  await old.press('Space');

  await expect(old).toBeFocused();

  await expect(old).toHaveAttribute('aria-pressed', 'true');

  await expect(total).toHaveText('$30');

  await expect(groups).toContainText(previousGroup);

  await expect(charts.locator('#charts-group-comparison')).toContainText('Change from ');

  await expect(groups).not.toContainText(currentGroup);

  // The repository's browser audits take an externally supplied axe script.
  if (process.env['CHARTS_AXE_SCRIPT']) {
    const violations = await page.evaluate(async () => {
      const browser = window as unknown as {
        axe: { run: (selector: string) => Promise<{ violations: { id: string; nodes: { target: unknown }[] }[] }> };
      };
      const result = await browser.axe.run('app-spending-charts');

      return result.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }));
    });

    expect(violations).toEqual([]);
  }

  await waitForRequestWindow(26);

  await page.reload();

  const unlock = page.getByLabel('Your PIN', { exact: true });

  await expect(total.or(unlock).first()).toBeVisible(householdSync);

  const needsPin = await unlock.isVisible();

  if (needsPin) {
    await unlock.fill(pin);
  }

  await expect(total).toHaveText('$50', householdSync);

  await expect(groups).toContainText(currentGroup);
}

export async function installChartsAudit(page: Page) {
  const axeScript = process.env['CHARTS_AXE_SCRIPT'];

  if (axeScript) {
    await page.context().addInitScript({ path: axeScript });
  }
}
