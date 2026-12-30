import assert from 'node:assert/strict';

import type { Locator } from '@playwright/test';

import { expect } from './fixtures';

function textStart(element: Element): number {
  const range = document.createRange();

  range.selectNodeContents(element);

  return range.getBoundingClientRect().left;
}

export async function expectActionAligned(title: Locator, action: Locator): Promise<void> {
  await expect(action).toBeVisible();

  const [titleX, actionX] = await Promise.all([title.evaluate(textStart), action.evaluate(textStart)]);

  expect(Math.abs(actionX - titleX)).toBeLessThan(0.5);

  const bounds = await action.boundingBox();

  expect(bounds?.height).toBeGreaterThanOrEqual(44);
}

export async function expectStackedActions(primary: Locator, ...secondary: Locator[]): Promise<void> {
  const page = primary.page();
  const originalViewport = page.viewportSize();
  const phone = { width: 390, height: 844 };

  await page.setViewportSize(phone);

  try {
    await expect(primary).toBeVisible();

    for (const action of secondary) {
      await expect(action).toBeVisible();
    }

    await expect(async () => {
      const main = await primary.boundingBox();
      const group = await primary.locator('..').boundingBox();

      assert(main && group, 'Expected the main action and its group to have bounds');

      expect(Math.abs(main.width - group.width)).toBeLessThan(1);
      expect(Math.abs(main.x - group.x)).toBeLessThan(1);

      let bottom = main.y + main.height;

      for (const action of secondary) {
        const bounds = await action.boundingBox();

        assert(bounds, 'Expected the secondary action to have bounds');

        expect(bounds.y).toBeGreaterThanOrEqual(bottom);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
        expect(Math.abs(bounds.x + bounds.width / 2 - (group.x + group.width / 2))).toBeLessThan(1);
        bottom = bounds.y + bounds.height;
      }
    }).toPass({ timeout: 5000 });
  } finally {
    if (originalViewport) {
      await page.setViewportSize(originalViewport);
    }
  }
}
