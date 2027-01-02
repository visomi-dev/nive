import type { Page } from '@playwright/test';

import { expect } from './fixtures';

export async function mockVaultSpaceWarning(page: Page) {
  await page.route('**/domains/private-resources/space-usage', (route) =>
    route.fulfill({ json: { usedBytes: 840, limitBytes: 1000, historyCleanupEnabled: false } }),
  );
}

export async function expectSeparateVaultNotices(page: Page) {
  const space = page.locator('app-vault-space-notice').getByRole('status');
  const change = keptChangeNotice(page);

  await expect(space).toHaveText(/Your vault is 84% full/);

  await expect(change).toBeVisible();

  const [spaceBounds, changeBounds] = await Promise.all([space.boundingBox(), change.boundingBox()]);

  expect(spaceBounds!.y + spaceBounds!.height).toBeLessThanOrEqual(changeBounds!.y);
}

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

export async function useMineReview(
  page: Page,
  space: 'personal' | 'household',
  pinValue: string,
  changeAgain: () => Promise<void>,
) {
  const spanish = Boolean(process.env['VIS745_SCREENSHOTS_DIR']);
  const timeout = 45_000;
  const notice = keptChangeNotice(page);
  const dialog = keptChangeDialog(page);
  const open = notice.getByRole('button', { name: spanish ? 'Revisar cambio' : 'Review change', exact: true });
  const save = dialog.getByRole('button', { name: spanish ? 'Usar mi cambio' : 'Use my change', exact: true });

  if (spanish && page.url().includes('/app/en/')) {
    await page.goto(page.url().replace('/app/en/', '/app/es/'));

    const pin = page.getByLabel('Tu PIN', { exact: true }).and(page.locator('input:enabled'));

    await expect(pin.or(open).filter({ visible: true }).first()).toBeVisible({ timeout });

    const needsPin = await pin.isVisible();

    if (needsPin) {
      await pin.fill(pinValue);
    }
  }

  await open.click({ timeout });

  await expect(dialog).toContainText('280');

  await expect(dialog).toContainText('260');

  await expect(save).toBeVisible();

  await captureKeptChange(page, `use-mine-${space}-${spanish ? 'es' : 'en'}`);

  const viewport = page.viewportSize();

  await page.setViewportSize({ width: 390, height: 844 });

  const previousFontSize = await page.evaluate(() => {
    const root = document.documentElement;
    const previous = root.style.fontSize;
    const normal = Number.parseFloat(getComputedStyle(root).fontSize);

    root.style.fontSize = `${normal * 2}px`;

    return previous;
  });

  await expect.poll(() => dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThan(2);

  await save.scrollIntoViewIfNeeded();

  await expect(save).toBeInViewport();

  await page.evaluate((size) => {
    document.documentElement.style.fontSize = size;
  }, previousFontSize);

  if (viewport) {
    await page.setViewportSize(viewport);
  }

  await changeAgain();

  await page.bringToFront();

  await save.click();

  const changed = dialog.getByRole('status');

  await expect(changed).toHaveText(
    spanish ? 'Volvió a cambiar. Revísalo otra vez.' : 'It changed again. Review it again.',
  );

  await expect(dialog).toContainText('300');

  await expect(dialog).toContainText('260');

  await expect(changed).toBeFocused();

  await captureKeptChange(page, `use-mine-${space}-stale-${spanish ? 'es' : 'en'}`);

  await save.click();

  await expect(notice).toHaveCount(0, { timeout });
}
