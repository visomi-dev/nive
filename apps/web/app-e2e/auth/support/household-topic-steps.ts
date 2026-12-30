import type { Locator, Page } from '@playwright/test';

import { expect } from './fixtures';
import { openMoreOptions } from './more-options';

export async function expectReflow(page: Page, ...controls: Locator[]): Promise<void> {
  await page.setViewportSize({ width: 320, height: 844 });

  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });

  await expect(page.locator('html')).toHaveCSS('font-size', '32px');

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);

  for (const control of controls) {
    await expect(control).toBeVisible();
  }

  await page.evaluate(() => {
    document.documentElement.style.removeProperty('font-size');
  });

  await page.setViewportSize({ width: 390, height: 844 });
}

export async function expectMemberActions(page: Page, roleLabel: string, removeLabel: string): Promise<void> {
  const actions = await openMoreOptions(page);
  const role = actions.getByRole('button', { name: roleLabel, exact: true });
  const remove = actions.getByRole('button', { name: removeLabel, exact: true });

  await expectReflow(page, role, remove);

  const roleBox = await role.boundingBox();
  const removeBox = await remove.boundingBox();

  expect(roleBox).not.toBeNull();
  expect(removeBox).not.toBeNull();
  expect(removeBox!.x).toBe(roleBox!.x);
  expect(removeBox!.width).toBe(roleBox!.width);
  expect(removeBox!.y).toBe(roleBox!.y + roleBox!.height);

  await page.keyboard.press('Escape');
}
