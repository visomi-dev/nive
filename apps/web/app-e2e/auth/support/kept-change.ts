import type { Page } from '@playwright/test';

export function keptChangeNotice(page: Page) {
  return page.locator('app-kept-change-review').getByRole('region');
}

export function keptChangeDialog(page: Page) {
  return page.locator('app-kept-change-review').getByRole('dialog');
}

export async function discardKeptChange(page: Page) {
  await keptChangeNotice(page).getByRole('button', { name: 'Discard', exact: true }).click();

  await keptChangeDialog(page).getByRole('button', { name: 'Discard', exact: true }).click();
}

export async function captureKeptChange(page: Page, name: string) {
  const directory = process.env['VIS745_SCREENSHOTS_DIR'];

  const locale = process.env['VIS745_SCREENSHOT_LOCALE'];

  if (!directory || (locale && !name.endsWith(`-${locale}`))) {
    return;
  }

  const viewport = page.viewportSize();

  await page.setViewportSize({ width: 390, height: 844 });

  const reviewing = await keptChangeDialog(page).isVisible();

  if (!reviewing) {
    await keptChangeNotice(page).scrollIntoViewIfNeeded();
  }

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });

    await page.evaluate(() => document.fonts.ready);

    await page.screenshot({ path: `${directory}/${name}-${theme}.png`, animations: 'disabled' });
  }

  await page.emulateMedia({ colorScheme: null, reducedMotion: null });

  if (viewport) {
    await page.setViewportSize(viewport);
  }
}
