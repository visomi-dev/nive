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
  buttons: [Locator, ...Locator[]],
  { group = buttons[0].locator('..'), quiet = [] }: { group?: Locator; quiet?: Locator[] } = {},
): Promise<void> {
  const page = group.page();
  const originalViewport = page.viewportSize();
  const actions = [...buttons, ...quiet];

  try {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });

      await expect(async () => {
        const [container, first, ...rest] = await Promise.all([
          group.boundingBox(),
          ...actions.map((action) => action.boundingBox()),
        ]);

        assert(container && first, 'Expected the first action and its group to have bounds');

        let bottom = container.y;

        for (const [index, bounds] of [first, ...rest].entries()) {
          assert(bounds, 'Expected every action to have bounds');

          expect(bounds.y).toBeGreaterThanOrEqual(bottom);
          expect(bounds.height).toBeGreaterThanOrEqual(44);
          bottom = bounds.y + bounds.height;

          if (index < buttons.length) {
            expect(bounds.width, `Action ${index + 1} fills its group at ${width}px`).toBeCloseTo(container.width, 0);
            expect(bounds.x).toBeCloseTo(container.x, 0);
            expect(bounds.height).toBeCloseTo(first.height, 0);
          } else {
            expect(bounds.x + bounds.width / 2).toBeCloseTo(container.x + container.width / 2, 0);
          }
        }
      }).toPass({ timeout: 5000 });
    }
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
