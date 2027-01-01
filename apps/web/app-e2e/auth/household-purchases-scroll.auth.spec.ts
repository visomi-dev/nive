import type { Locator } from '@playwright/test';

import { openOverviewShortcuts } from './support/more-options';
import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold, householdHome, householdSync } from './support/household';
import { setupPersonalVault, vaultSync } from './support/ledger';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

function checklistPosition(row: Locator) {
  return row.evaluate((element) => ({
    top: element.getBoundingClientRect().top,
    scroll: element.closest('[data-slot="page-scroll"]')!.scrollTop,
  }));
}

async function expectInPlace(row: Locator, before: Awaited<ReturnType<typeof checklistPosition>>) {
  const position = await checklistPosition(row);

  expect(position).toEqual(before);
}

test(
  'keeps the checklist in place through rapid checks, an uncheck, and sync',
  {
    tag: ['@household', '@sync'],
  },
  async ({ page }) => {
    test.setTimeout(240_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await householdHome(page);

    await createHousehold(page);

    const overviewMenu = await openOverviewShortcuts(page, 'household');

    await overviewMenu.getByRole('link', { name: 'Shopping', exact: true }).click();

    await page.getByRole('button', { name: 'Plan a purchase' }).click();

    await page.getByLabel('Purchase name').fill('Weekly groceries');

    await page.getByRole('button', { name: 'Save purchase' }).click();

    const names = Array.from({ length: 25 }, (_, index) => `Grocery ${String(index + 1).padStart(2, '0')}`);
    const items = page.getByRole('list', { name: 'Items', exact: true });
    const item = (index: number) => items.getByRole('button', { name: new RegExp(`^${names[index]}`) });
    const order = () => items.getByRole('button', { name: /^Grocery/ }).allTextContents();
    const pending = page.getByText('Your checks are waiting to sync.', { exact: true });

    for (const [index, name] of names.entries()) {
      await waitForRequestWindow(8);

      await page.getByRole('button', { name: 'Add item', exact: true }).click();

      await page.getByLabel('Item name', { exact: true }).fill(name);

      await page.getByRole('button', { name: 'Save item', exact: true }).click();

      await expect(item(index)).toBeVisible(householdSync);

      await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
    }

    const saved = () =>
      page.waitForResponse((response) => response.url().endsWith('/sync/push') && response.ok(), householdSync);

    const middle = item(12);

    await middle.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));

    const beforeChecks = await checklistPosition(middle);
    const beforeOrder = await order();
    const expectSameOrder = async () => {
      const currentOrder = await order();

      expect(currentOrder).toEqual(beforeOrder);
    };
    const checksSaved = saved();

    expect(beforeChecks.scroll).toBeGreaterThan(0);

    for (const index of [12, 13, 14]) {
      const row = item(index);
      const beforeCheck = await checklistPosition(row);

      await row.tap();

      await expect(row).toHaveAttribute('aria-pressed', 'true');

      await expectInPlace(row, beforeCheck);
    }

    await checksSaved;

    await expect(pending).toBeHidden(householdSync);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

    await expectInPlace(middle, beforeChecks);

    await expectSameOrder();

    let releaseUpload!: () => void;
    const upload = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });
    const uploadStarted = page.waitForRequest('**/sync/push', householdSync);
    const uncheckSaved = saved();

    await page.route(
      '**/sync/push',
      async (route) => {
        await upload;

        await route.continue();
      },
      { times: 1 },
    );

    try {
      await middle.press('Space');

      await expect(middle).toHaveAttribute('aria-pressed', 'false');

      await expect(pending).toBeVisible();

      await expectInPlace(middle, beforeChecks);

      await uploadStarted;

      await expectInPlace(middle, beforeChecks);

      releaseUpload();

      await uncheckSaved;

      await expect(pending).toBeHidden(householdSync);

      await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

      await expect(middle).toBeFocused();

      await expectInPlace(middle, beforeChecks);

      await expectSameOrder();
    } finally {
      releaseUpload();
    }
  },
);
