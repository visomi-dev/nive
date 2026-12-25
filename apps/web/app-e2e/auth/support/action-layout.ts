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
