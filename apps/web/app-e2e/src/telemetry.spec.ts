import type { Page } from '@playwright/test';

import { ensureAppWorkerControlsPage } from '../support/app-worker';

import { expect, test } from './support/fixtures';

import { browserConsentKey } from '@visomi-stack/web-shared-observability';

const area = { tag: ['@telemetry', '@consent', '@gateway'] };

function missingPage(locale = 'en'): string {
  return `${String(test.info().project.metadata['vaultOrigin'])}/${locale}/missing-page`;
}

test.beforeEach(async ({ page }) => {
  const initial = await page.goto(`${missingPage()}?worker=warmup`);

  expect(initial?.status()).toBe(404);

  await ensureAppWorkerControlsPage(page, 'en');

  // A saved choice exercises initial document performance without collecting before opt-in.
  await page.addInitScript((key) => localStorage.setItem(key, 'accept:0-0-0-1'), browserConsentKey);
});

async function navigateThroughWorker(page: Page, path = missingPage()) {
  const navigation = await page.goto(path);

  expect(navigation?.status()).toBe(404);
  expect(navigation?.fromServiceWorker()).toBe(true);

  return navigation!;
}

function expectSsrNonce(html: string, headers: Record<string, string>) {
  const nonce = html.match(/ngcspnonce="([^"]+)"/i)?.[1];

  expect(nonce).toBeTruthy();
  expect(headers['content-security-policy']).toContain(`'nonce-${nonce}'`);
  expect(headers['content-security-policy']).not.toContain('unsafe-inline');
  expect(headers['cache-control']).toBe('no-store');
  expect(html).not.toContain('__VISOMI_CSP_NONCE__');
  expect(html).toMatch(/<script[^>]+nonce="[^"]+"[^>]*>/);

  return nonce;
}

test('uses a fresh CSP nonce per response for SSR and hydration scripts', area, async ({ page, request }) => {
  const english = await request.get(missingPage());
  const spanish = await request.get(missingPage('es'));

  expect(english.status()).toBe(404);
  expect(spanish.status()).toBe(404);
  const englishHtml = await english.text();
  const spanishHtml = await spanish.text();
  const nonces = [expectSsrNonce(englishHtml, english.headers()), expectSsrNonce(spanishHtml, spanish.headers())];

  for (const path of [missingPage(), `${missingPage()}?visit=return`]) {
    const document = await navigateThroughWorker(page, path);
    const html = await document.text();

    nonces.push(expectSsrNonce(html, document.headers()));

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');
  }

  expect(new Set(nonces).size).toBe(nonces.length);
});

test('keeps browser telemetry off on the vault origin with stored consent', area, async ({ page, request }) => {
  // eslint-disable-next-line playwright/no-skipped-test
  test.skip(test.info().project.name !== 'gateway-angular-chromium', 'Exercises the split gateway.');
  const observed: string[] = [];

  page.on('request', (outgoing) => {
    const path = new URL(outgoing.url()).pathname;

    if (path.startsWith('/telemetry/')) {
      observed.push(path);
    }
  });

  await navigateThroughWorker(page);

  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const [configuration, intake] = await Promise.all([
    request.get(new URL('/telemetry/config', missingPage()).href),
    request.post(new URL('/telemetry/errors', missingPage()).href, { data: {} }),
  ]);

  expect(observed).toEqual([]);
  expect([configuration.status(), intake.status()]).toEqual([404, 404]);
});

test('keeps Angular source maps private', area, async ({ request }) => {
  const document = await request.get(missingPage());
  const html = await document.text();
  const src = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];

  expect(src).toBeTruthy();
  const path = new URL(src!, document.url());
  const [raw, encoded] = await Promise.all([request.get(`${path.href}.map`), request.get(`${path.href}%2Emap`)]);

  expect(raw.status()).toBe(404);
  expect(encoded.status()).toBe(404);
});
