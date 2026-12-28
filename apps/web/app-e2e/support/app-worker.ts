import { expect, type Page } from '@playwright/test';

export async function ensureAppWorkerControlsPage(page: Page, locale: 'en' | 'es'): Promise<void> {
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
  if (!controlled) {
    await page.reload();
  }

  const controller = await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL);

  expect(controller).toBe(script.href);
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
