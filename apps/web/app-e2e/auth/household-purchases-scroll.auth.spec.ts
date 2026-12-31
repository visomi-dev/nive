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
    const cart = page.getByRole('region', { name: 'In the cart' });
    const item = (section: Locator, index: number) =>
      section.getByRole('button', { name: new RegExp(`^${names[index]}`) });
    const pending = page.getByText('Your checks are waiting to sync.', { exact: true });

    for (const [index, name] of names.entries()) {
      await waitForRequestWindow(8);

      await items.getByRole('button', { name: 'Add item', exact: true }).click();

      await page.getByLabel('Item name', { exact: true }).fill(name);

      await page.getByRole('button', { name: 'Save item', exact: true }).click();

      await expect(item(items, index)).toBeVisible(householdSync);

      await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
    }

    const saved = () =>
      page.waitForResponse((response) => response.url().endsWith('/sync/push') && response.ok(), householdSync);

    const middle = item(items, 12);

    await middle.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));

    const beforeChecks = await checklistPosition(middle);
    const checksSaved = saved();

    expect(beforeChecks.scroll).toBeGreaterThan(0);

    for (const index of [12, 13, 14]) {
      await item(items, index).tap();

      await expect(item(cart, index)).toHaveAttribute('aria-pressed', 'true');

      await expect(item(items, index + 1)).toBeFocused();

      const afterCheck = await checklistPosition(item(items, index + 1));

      expect(afterCheck.scroll).toBe(beforeChecks.scroll);
      expect(Math.abs(afterCheck.top - beforeChecks.top)).toBeLessThanOrEqual(1);
    }

    await checksSaved;

    await expect(pending).toBeHidden(householdSync);

    await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

    await expect(item(items, 15)).toBeFocused();

    const afterCheckSave = await checklistPosition(item(items, 15));

    expect(afterCheckSave.scroll).toBe(beforeChecks.scroll);
    expect(Math.abs(afterCheckSave.top - beforeChecks.top)).toBeLessThanOrEqual(1);

    const checked = item(cart, 12);
    const nextInCart = item(cart, 13);

    // Leave enough scroll range below the cart to absorb the row added above it.
    await checked.evaluate((element) => element.scrollIntoView({ block: 'end', behavior: 'instant' }));

    await expect(checked).toBeInViewport({ ratio: 0.9 });

    const beforeUncheck = await checklistPosition(checked);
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
      await checked.tap();

      await expect(item(items, 12)).toHaveAttribute('aria-pressed', 'false');

      await expect(pending).toBeVisible();

      await expect(nextInCart).toBeFocused();

      const afterUncheck = await checklistPosition(nextInCart);

      expect(Math.abs(afterUncheck.top - beforeUncheck.top)).toBeLessThanOrEqual(1);
      expect(afterUncheck.scroll).toBeGreaterThan(beforeUncheck.scroll);

      await uploadStarted;

      await expect(nextInCart).toBeFocused();

      const duringSave = await checklistPosition(nextInCart);

      expect(duringSave).toEqual(afterUncheck);

      releaseUpload();

      await uncheckSaved;

      await expect(pending).toBeHidden(householdSync);

      await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

      await expect(nextInCart).toBeFocused();

      const afterSave = await checklistPosition(nextInCart);

      expect(afterSave).toEqual(afterUncheck);
    } finally {
      releaseUpload();
    }
  },
);
