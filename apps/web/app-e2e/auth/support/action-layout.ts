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

export async function expectStackedActions(
  fullWidth: Locator | { group: Locator; buttons: [Locator, Locator] },
  ...secondary: Locator[]
): Promise<void> {
  const { group, buttons } =
    'group' in fullWidth ? fullWidth : { group: fullWidth.locator('..'), buttons: [fullWidth] };
  const [first] = buttons;
  const page = first.page();
  const originalViewport = page.viewportSize();
  const phone = { width: 390, height: 844 };

  await page.setViewportSize(phone);

  try {
    for (const action of [...buttons, ...secondary]) {
      await expect(action).toBeVisible();
    }

    await expect(async () => {
      const main = await first.boundingBox();
      const container = await group.boundingBox();

      assert(main && container, 'Expected the first action and its group to have bounds');

      let bottom = container.y;

      for (const action of buttons) {
        const bounds = await action.boundingBox();

        assert(bounds, 'Expected the full-width action to have bounds');

        expect(Math.abs(bounds.width - container.width)).toBeLessThan(1);
        expect(Math.abs(bounds.height - main.height)).toBeLessThan(1);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
        expect(Math.abs(bounds.x - container.x)).toBeLessThan(1);
        expect(bounds.y).toBeGreaterThanOrEqual(bottom);
        bottom = bounds.y + bounds.height;
      }

      for (const action of secondary) {
        const bounds = await action.boundingBox();

        assert(bounds, 'Expected the secondary action to have bounds');

        expect(bounds.y).toBeGreaterThanOrEqual(bottom);
        expect(bounds.height).toBeGreaterThanOrEqual(44);
        expect(Math.abs(bounds.x + bounds.width / 2 - (container.x + container.width / 2))).toBeLessThan(1);
        bottom = bounds.y + bounds.height;
      }
    }).toPass({ timeout: 5000 });
  } finally {
    if (originalViewport) {
      await page.setViewportSize(originalViewport);
    }
  }
}

export async function expectCenteredActionRow(first: Locator, last: Locator): Promise<void> {
  await expect(async () => {
    const left = await first.boundingBox();
    const right = await last.boundingBox();
    const group = await first.locator('..').boundingBox();

    assert(left && right && group, 'Expected both actions and their group to have bounds');

    expect(Math.abs(left.y - right.y)).toBeLessThan(1);
    expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect(Math.abs((left.x + right.x + right.width) / 2 - (group.x + group.width / 2))).toBeLessThan(1);
  }).toPass({ timeout: 5000 });
}
