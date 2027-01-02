import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Locator, Page } from '@playwright/test';

import { expect, test } from './fixtures';

export async function expectVaultCopyFits(page: Page, copy: Locator) {
  const viewport = page.viewportSize()!;

  await page.setViewportSize({ width: 320, height: viewport.height });

  try {
    await expect(copy).toBeVisible();

    await page.evaluate(() => document.fonts.ready);

    const fits = await copy.evaluate((element) => {
      const width = document.documentElement.clientWidth;
      const text = document.createRange();

      text.selectNodeContents(element);

      return (
        document.documentElement.scrollWidth <= width + 1 &&
        [...text.getClientRects()].every(({ left, right }) => left >= -1 && right <= width + 1)
      );
    });

    expect(fits, 'Vault copy fits a 320 px viewport').toBe(true);
  } finally {
    await page.setViewportSize(viewport);
  }
}

export async function capture(page: Page, name: string) {
  const directory = process.env['SITE_DATA_EVICTION_CAPTURE_DIR'];

  if (!directory) {
    return;
  }

  const output = join(directory, test.info().project.name);

  await mkdir(output, { recursive: true });

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });

    await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.evaluate(() => document.fonts.ready);

    await page.screenshot({
      path: join(output, `${name}-${colorScheme}.png`),
      animations: 'disabled',
      maskColor: '#718077',
      mask: name.endsWith('-recovered')
        ? [page.locator('textarea')]
        : [page.getByRole('status', { name: /^Código de vinculación/ })],
    });
  }
}

export async function eraseSiteData(page: Page, keepCookies: boolean, offline = false) {
  const context = page.context();
  const cookies = await context.cookies();
  const blank = new URL('/__e2e-site-data-erase__', page.url()).href;

  expect(cookies.length).toBeGreaterThan(0);

  await page.evaluate(() => {
    localStorage.setItem('e2e-erase-local', 'present');
    sessionStorage.setItem('e2e-erase-session', 'present');
  });

  // Leave the app so open database connections and its in-memory vault cannot survive the erase.
  // Keep the same tab and origin so its actual sessionStorage and cookies can be tested.
  await page.route(blank, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Site data test</title>' }),
  );

  if (offline) {
    // Reconnect with no app document open, so the pending edit cannot sync.
    await page.goto('about:blank');

    await context.setOffline(false);
  }

  await page.goto(blank);

  const result = await page.evaluate(async () => {
    const [databases, cached, workers] = await Promise.all([
      indexedDB.databases(),
      caches.keys(),
      navigator.serviceWorker.getRegistrations(),
    ]);
    const before = {
      databases: databases.length,
      caches: cached.length,
      workers: workers.length,
      local: localStorage.getItem('e2e-erase-local'),
      session: sessionStorage.getItem('e2e-erase-session'),
    };

    for (const registration of workers) {
      await registration.unregister();
    }

    for (const { name } of databases) {
      if (!name) {
        continue;
      }

      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);

        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('App database still open during site-data erase'));
      });
    }

    for (const cache of cached) {
      await caches.delete(cache);
    }

    localStorage.clear();
    sessionStorage.clear();

    const [remainingDatabases, remainingCaches, remainingWorkers] = await Promise.all([
      indexedDB.databases(),
      caches.keys(),
      navigator.serviceWorker.getRegistrations(),
    ]);

    return {
      before,
      after: {
        databases: remainingDatabases.length,
        caches: remainingCaches.length,
        workers: remainingWorkers.length,
        local: localStorage.length,
        session: sessionStorage.length,
      },
    };
  });

  expect(result.before).toMatchObject({ local: 'present', session: 'present' });
  expect(result.before.databases).toBeGreaterThan(0);
  expect(result.before.caches).toBeGreaterThan(0);
  expect(result.before.workers).toBeGreaterThan(0);
  expect(result.after).toEqual({ databases: 0, caches: 0, workers: 0, local: 0, session: 0 });

  if (!keepCookies) {
    await context.clearCookies();
  }

  const remainingCookies = await context.cookies();

  expect(remainingCookies).toEqual(keepCookies ? cookies : []);

  await page.unroute(blank);
}
