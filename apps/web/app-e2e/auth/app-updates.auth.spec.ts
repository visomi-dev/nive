import { join } from 'node:path';

import { expect, test, type Page } from '@playwright/test';

import {
  entry,
  openWorkerApp,
  passwordEntry,
  releaseMarker,
  returnToForeground,
  serveAppUpdate,
} from './support/app-update-deployment';

const area = { tag: '@shell' };
const viewport = { width: 390, height: 844 };
const loadedReleasesKey = 'fixture:loaded-releases';
const notice = (page: Page) => page.getByRole('status').filter({ hasText: 'Hay una versión nueva' });
const action = (page: Page) => page.getByRole('button', { name: 'Actualizar', exact: true });

test.use({ viewport, reducedMotion: 'reduce' });

test.describe('two app releases', () => {
  test.use({ serviceWorkers: 'allow' });

  let app: Awaited<ReturnType<typeof serveAppUpdate>>;

  test.beforeEach(async () => {
    const deployment = await serveAppUpdate();

    app = deployment;
  });

  test.afterEach(async () => {
    await app.close();
  });

  test('updates a cached entry automatically after one reopen', area, async ({ context, page }) => {
    const url = app.origin + entry;

    await openWorkerApp(page, url, 'Entra a Nive', 'Entrar');

    await page.close();

    app.deploy(true);

    const reopened = await context.newPage();

    await recordDocumentLoads(reopened);

    await reopened.goto(url);

    await expect(releaseMarker(reopened)).toHaveAttribute('content', 'two');

    await expect(reopened.getByRole('heading', { name: 'Entra a Nive', exact: true })).toBeVisible();

    const loadedReleases = await reopened.evaluate((key) => sessionStorage.getItem(key), loadedReleasesKey);

    expect(loadedReleases).toBe('one,two');
  });

  test('updates an idle open app on foreground return', area, async ({ page }) => {
    await openWorkerApp(page, app.origin + entry, 'Entra a Nive', 'Entrar');

    app.deploy();

    await returnToForeground(page);

    await expect(releaseMarker(page)).toHaveAttribute('content', 'two');

    await expect(page.getByRole('heading', { name: 'Entra a Nive', exact: true })).toBeVisible();

    await expect(notice(page)).toHaveCount(0);
  });

  test('asks before updating a typed sign-in form and preserves it on cancel', area, async ({ page }) => {
    await openWorkerApp(page, app.origin + passwordEntry, 'Entrar con contraseña', 'Entrar');

    const email = page.getByRole('textbox', { name: 'Correo electrónico', exact: true });
    const formHeading = page.getByRole('heading', { name: 'Entrar con contraseña', exact: true });

    await email.fill('inventado@example.test');

    const before = await formHeading.boundingBox();

    app.deploy();

    await returnToForeground(page);

    await expect(notice(page)).toBeVisible();

    await expect(releaseMarker(page)).toHaveAttribute('content', 'one');

    const after = await formHeading.boundingBox();

    expect(after).toEqual(before);

    await captureNotice(page);

    await action(page).focus();

    await page.keyboard.press('Enter');

    const confirmation = page.getByRole('dialog', { name: '¿Actualizar ahora?' });

    await expect(confirmation).toBeVisible();

    await expect(confirmation.getByRole('button', { name: 'Cancelar' })).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(confirmation).toBeHidden();

    await expect(action(page)).toBeFocused();

    await expect(email).toHaveValue('inventado@example.test');

    await action(page).click();

    await confirmation.getByRole('button', { name: 'Actualizar', exact: true }).click();

    await expect(releaseMarker(page)).toHaveAttribute('content', 'two');

    await expect(email).toBeEmpty();
  });
});

async function recordDocumentLoads(page: Page): Promise<void> {
  // Angular can signal a same-document navigation on the same URL as either load.
  await page.addInitScript(
    ({ path, key }) => {
      if (window !== window.top || location.pathname !== path) {
        return;
      }

      document.addEventListener(
        'DOMContentLoaded',
        () => {
          const release = document.querySelector('meta[name=fixture-release]')?.getAttribute('content');
          const loaded = sessionStorage.getItem(key);

          sessionStorage.setItem(key, [loaded, release].filter(Boolean).join(','));
        },
        { once: true },
      );
    },
    { path: entry, key: loadedReleasesKey },
  );
}

async function captureNotice(page: Page): Promise<void> {
  const directory = process.env['APP_UPDATE_CAPTURES_DIR'];

  if (!directory) {
    return;
  }

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });

    await page.evaluate(() => document.fonts.ready);

    await page.screenshot({ path: join(directory, `sign-in-${colorScheme}.png`), animations: 'disabled' });
  }
}
