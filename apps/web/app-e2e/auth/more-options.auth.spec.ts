import assert from 'node:assert/strict';

import type { Locator, Page } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';
import { createLedgerAccount, setupPersonalVault } from './support/ledger';
import { moreOptionsTrigger, openMoreOptions } from './support/more-options';

test.use({ reducedMotion: 'reduce', hasTouch: true });

async function expectOptionsPosition(
  page: Page,
  trigger: Locator,
  options: Locator,
  layout: 'sheet' | 'menu',
): Promise<void> {
  const viewport = page.viewportSize()!;
  const [button, panel] = await Promise.all([trigger.boundingBox(), options.boundingBox()]);

  assert(button && panel, 'Expected the trigger and dialog to have bounds');
  expect(button.width).toBeGreaterThanOrEqual(44);
  expect(button.height).toBeGreaterThanOrEqual(44);

  if (layout === 'sheet') {
    expect(panel.y + panel.height).toBeCloseTo(viewport.height, 0);
    expect(panel.width).toBe(viewport.width);
  } else {
    expect(Math.abs(panel.x + panel.width - (button.x + button.width))).toBeLessThan(1);
    expect(panel.y).toBeGreaterThanOrEqual(button.y + button.height);
  }
}

for (const { width, height, layout } of [
  { width: 390, height: 844, layout: 'sheet' },
  { width: 1366, height: 900, layout: 'menu' },
] as const) {
  test(`uses an accessible account options ${layout} at ${width}px`, { tag: '@personal' }, async ({ page }) => {
    test.setTimeout(120_000);

    await page.setViewportSize({ width, height });

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await createLedgerAccount(page, 'Options test account');

    await expect(moreOptionsTrigger(page)).toHaveCount(0);

    await page
      .locator('app-personal-accounts')
      .getByRole('link', { name: /^Options test account/ })
      .click();

    const trigger = moreOptionsTrigger(page);
    const options = page.getByRole('dialog', { name: 'More options', exact: true });

    const title = page.getByRole('heading', { name: 'Options test account', exact: true, level: 1 });
    const [titleBox, triggerBox] = await Promise.all([title.boundingBox(), trigger.boundingBox()]);

    assert(titleBox && triggerBox, 'Expected the screen title and trigger to have bounds');
    expect(triggerBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width);
    expect(Math.abs(titleBox.y + titleBox.height / 2 - (triggerBox.y + triggerBox.height / 2))).toBeLessThan(1);

    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');

    await expect(options).toHaveCount(0);

    await openMoreOptions(page, 'Enter');

    await expectOptionsPosition(page, trigger, options, layout);

    await expect(options).toHaveCSS('animation-name', 'none');

    await expect(options).toMatchAriaSnapshot(`
      - dialog "More options":
        - button "Rename Options test account"
        - button "Edit account type for Options test account"
        - button "Archive Options test account"
    `);

    const rename = options.getByRole('button', { name: 'Rename Options test account' });
    const editType = options.getByRole('button', { name: /^Edit account type/ });
    const archive = options.getByRole('button', { name: /^Archive Options test account/ });
    const arrowPositions = await options
      .locator('.menu-chevron')
      .evaluateAll((arrows) => arrows.map((arrow) => arrow.getBoundingClientRect().right));

    expect(arrowPositions).toHaveLength(3);
    expect(Math.max(...arrowPositions) - Math.min(...arrowPositions)).toBeLessThan(1);

    await expect(rename).toBeFocused();

    await page.keyboard.press('Tab');

    await expect(editType).toBeFocused();

    await page.keyboard.press('Tab');

    await expect(archive).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(options).toHaveCount(0);

    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await expect(trigger).toBeFocused();

    await openMoreOptions(page, 'Space');

    await page.touchscreen.tap(12, 12);

    await expect(options).toHaveCount(0);

    await expect(trigger).toBeFocused();

    await openMoreOptions(page);

    await rename.press('Enter');

    await expect(options).toHaveCount(0);

    await expect(page.getByRole('textbox', { name: 'Account name', exact: true })).toBeFocused();

    await openMoreOptions(page);

    await expect(rename).toBeDisabled();

    await expect(archive).toBeDisabled();

    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await openMoreOptions(page);

    await archive.press('Enter');

    const confirmation = page.getByRole('dialog', { name: 'Archive account?', exact: true });

    await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(confirmation).toHaveCount(0);

    await expect(trigger).toBeFocused();

    await page.goBack();

    await expect(page.getByRole('heading', { name: 'Accounts', exact: true, level: 1 })).toBeVisible();

    await expect(moreOptionsTrigger(page)).toHaveCount(0);
  });
}
