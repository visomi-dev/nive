import type { Locator, Page } from '@playwright/test';

import { expect } from './fixtures';

const label = /^(More options|Más opciones)$/;

export const moreOptionsTrigger = (scope: Locator | Page, name: string | RegExp = label) =>
  scope.getByRole('button', { name, exact: true });

export async function openMoreOptions(
  scope: Locator | Page,
  key?: 'Enter' | 'Space',
  name: string | RegExp = label,
): Promise<Locator> {
  const trigger = moreOptionsTrigger(scope, name);

  if (key) {
    await trigger.press(key);
  } else {
    await trigger.click();
  }

  await expect(trigger).toHaveAttribute('aria-expanded', 'true');

  const panel = scope.getByRole('dialog', { name, exact: true });

  await expect(panel).toBeVisible();

  // The phone sheet slides in. WebKit can report a new position for each row measured before it stops.
  await panel.evaluate((sheet) => Promise.all(sheet.getAnimations().map(({ finished }) => finished)));

  return panel;
}

export function openOverviewShortcuts(scope: Locator | Page, space: 'personal' | 'household', key?: 'Enter' | 'Space') {
  const name =
    space === 'personal' ? /^(Personal shortcuts|Atajos de Personal)$/ : /^(Household shortcuts|Atajos de Hogar)$/;

  return openMoreOptions(scope, key, name);
}
