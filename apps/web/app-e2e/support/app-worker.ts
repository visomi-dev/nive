import { expect, type Page } from '@playwright/test';

export async function ensureAppWorkerControlsPage(
  page: Page,
  locale: 'en' | 'es',
  { allowReload = true } = {},
): Promise<void> {
  const script = new URL(`/app/${locale}/app-shell-worker.js`, page.url());

  await expect
    .poll(() =>
      page.evaluate(async () => {
        const registration = await navigator.serviceWorker.getRegistration();

        return { script: registration?.active?.scriptURL, state: registration?.active?.state };
      }),
    )
    .toEqual({ script: script.href, state: 'activated' });

  const controlled = await page.evaluate(() => navigator.serviceWorker.controller !== null);

  // A document whose navigation crossed activation can miss the initial claim.
  if (allowReload && !controlled) {
    await page.reload();
  }

  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(script.href);
}

export async function waitForCachedAppShell(page: Page, locale: 'en' | 'es'): Promise<void> {
  const scope = `/app/${locale}/`;
  const shell = `${scope}index.csr.html`;

  await ensureAppWorkerControlsPage(page, locale, { allowReload: false });

  await expect
    .poll(
      () =>
        page.evaluate(
          async ({ cachePrefix, assetPath }) => {
            const names = await caches.keys();
            const ngswCaches = names.filter((name) => name.startsWith('ngsw:')).sort();
            const cachesContainingShell: string[] = [];

            // A named CacheStorage match is read-only even if a cache disappears after listing it.
            for (const name of ngswCaches) {
              const response = await caches.match(assetPath, { cacheName: name, ignoreVary: true });

              if (response) {
                cachesContainingShell.push(name);
              }
            }

            const appShellCached = cachesContainingShell.some(
              (name) => name.startsWith(cachePrefix) && name.endsWith(':assets:app-shell:cache'),
            );

            return { appShellCached, ngswCaches, cachesContainingShell };
          },
          { cachePrefix: `ngsw:${scope}:`, assetPath: shell },
        ),
      { message: `Expected ${shell} in the Angular app-shell asset cache` },
    )
    .toEqual(expect.objectContaining({ appShellCached: true }));
}

export async function waitForAppShellPrefetch(page: Page, locale: 'en' | 'es'): Promise<void> {
  await ensureAppWorkerControlsPage(page, locale);

  // A controlled asset request waits for Angular's initial localhost prefetch.
  const shellReady = await page.evaluate(async (url) => {
    const response = await fetch(url);

    return response.ok;
  }, `/app/${locale}/index.csr.html`);

  expect(shellReady).toBe(true);
}
