import type { Page } from '@playwright/test';

import { ensureAppWorkerControlsPage } from '../support/app-worker';

import { expect, test } from './support/fixtures';

import { browserConsentKey } from '@visomi-stack/web-shared-observability';

const area = { tag: ['@telemetry', '@consent', '@gateway'] };
const foundations = '/app/en/foundations';

test.beforeEach(async ({ page }) => {
  const initial = await page.goto(`${foundations}?worker=warmup`);

  expect(initial?.status()).toBe(200);

  await ensureAppWorkerControlsPage(page, 'en');

  // A saved choice exercises initial document performance without collecting before opt-in.
  await page.addInitScript((key) => localStorage.setItem(key, 'accept:0-0-0-1'), browserConsentKey);
});

async function navigateThroughWorker(page: Page, path = foundations) {
  const navigation = await page.goto(path);

  expect(navigation?.status()).toBe(200);
  expect(navigation?.fromServiceWorker()).toBe(true);

  return navigation!;
}

test(
  'measures Angular router transitions without URLs, parameters, fragments or navigation IDs',
  area,
  async ({ page }) => {
    const reports: { payload: Record<string, unknown>; status: number; fromWorker: boolean }[] = [];

    page.on('response', (response) => {
      if (response.url().endsWith('/telemetry/performance')) {
        reports.push({
          payload: response.request().postDataJSON(),
          status: response.status(),
          fromWorker: response.fromServiceWorker(),
        });
      }
    });

    await navigateThroughWorker(page);

    await expect.poll(() => reports.length).toBeGreaterThan(0);

    await page.evaluate(() => {
      // Exercise the real router through its browser history listener, without a test-only application API.
      history.pushState(null, '', '?customer=SYNTHETIC_PRIVATE_ROUTE#SYNTHETIC_PRIVATE_ROUTE');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await expect
      .poll(
        () =>
          reports.filter(({ payload }) =>
            (payload['measurements'] as { name: string }[]).some(({ name }) => name === 'route_completed'),
          ).length,
      )
      .toBe(1);

    const transition = reports.find(({ payload }) =>
      (payload['measurements'] as { name: string }[]).some(({ name }) => name === 'route_completed'),
    )!;

    expect(transition.status).toBe(202);
    expect(transition.fromWorker).toBe(false);
    expect(transition.payload).toEqual({
      application: 'web-app',
      screen: 'home',
      measurements: [{ name: 'route_completed', value: expect.any(Number) }],
    });
    expect(JSON.stringify(reports)).not.toContain('SYNTHETIC_PRIVATE_ROUTE');
  },
);

test(
  'measures real page performance without exporting URLs, attribution or browser identifiers',
  area,
  async ({ page }) => {
    const reports: {
      payload: Record<string, unknown>;
      status: number;
      headers: Record<string, string>;
      fromWorker: boolean;
    }[] = [];

    page.on('response', async (response) => {
      if (!response.url().endsWith('/telemetry/performance')) {
        return;
      }

      const request = response.request();
      const headers = await request.allHeaders();

      reports.push({
        payload: request.postDataJSON(),
        status: response.status(),
        headers,
        fromWorker: response.fromServiceWorker(),
      });
    });

    await navigateThroughWorker(page, `${foundations}?secret=SYNTHETIC_PRIVATE_PERFORMANCE`);

    const origin = new URL(page.url()).origin;

    await expect
      .poll(() =>
        reports.flatMap((report) => report.payload['measurements'] as { name: string }[]).map(({ name }) => name),
      )
      .toEqual(expect.arrayContaining(['load', 'ttfb', 'fcp']));

    for (const report of reports) {
      expect(report.status).toBe(202);
      expect(report.fromWorker).toBe(false);
      expect(Object.keys(report.payload).sort()).toEqual(['application', 'measurements', 'screen']);
      expect(report.payload['application']).toBe('web-app');
      expect(report.payload['screen']).toBe('home');
      expect(report.headers).not.toHaveProperty('cookie');
      expect(report.headers).not.toHaveProperty('referer');
      expect(report.headers['origin']).toBe(origin);
      for (const measurement of report.payload['measurements'] as { name: string; value: number }[]) {
        expect(Object.keys(measurement).sort()).toEqual(['name', 'value']);
        expect(['cls', 'fcp', 'inp', 'lcp', 'ttfb', 'dom_interactive', 'dom_content_loaded', 'load']).toContain(
          measurement.name,
        );
        expect(Number.isFinite(measurement.value)).toBe(true);
        expect(measurement.value).toBeGreaterThanOrEqual(0);
      }
    }
    expect(JSON.stringify(reports.map(({ payload }) => payload))).not.toContain('SYNTHETIC_PRIVATE_PERFORMANCE');
  },
);

test('reports browser failures without private data and keeps source maps private', area, async ({ page, request }) => {
  const reports: { payload: Record<string, unknown>; status: number; fromWorker: boolean }[] = [];

  page.on('response', (response) => {
    if (response.url().endsWith('/telemetry/errors')) {
      reports.push({
        payload: response.request().postDataJSON(),
        status: response.status(),
        fromWorker: response.fromServiceWorker(),
      });
    }
  });

  const configuration = page.waitForResponse((response) => response.url().endsWith('/telemetry/config'));

  await navigateThroughWorker(page);

  const response = await configuration;
  const config = await response.json();
  const asset = config.assets.find((entry: { path: string }) => entry.path.startsWith('/app/'));

  expect(response.status()).toBe(200);
  expect(response.fromServiceWorker()).toBe(false);
  expect(config.assets.length).toBeGreaterThan(0);

  await page.evaluate(() => {
    const marker = 'SYNTHETIC_PRIVATE_BROWSER_MARKER';
    const error = new TypeError(marker);

    window.dispatchEvent(
      new ErrorEvent('error', {
        error,
        message: marker,
        filename: `${window.location.origin}/private/${marker}`,
        lineno: 1,
        colno: 1,
      }),
    );
    window.dispatchEvent(
      new PromiseRejectionEvent('unhandledrejection', {
        promise: Promise.resolve(),
        reason: { customer: marker },
      }),
    );
  });

  await page.evaluate((telemetryAsset) => {
    const error = new RangeError('SYNTHETIC_PRIVATE_BROWSER_MARKER');

    error.stack = `RangeError: SYNTHETIC_PRIVATE_BROWSER_MARKER\n at synthetic (${window.location.origin}${telemetryAsset.path}:1:1)`;
    window.dispatchEvent(
      new ErrorEvent('error', {
        error,
        filename: window.location.origin + telemetryAsset.path,
        lineno: 1,
        colno: 1,
      }),
    );
  }, asset);

  await expect.poll(() => reports.length).toBe(3);

  expect(reports.map((report) => report.status)).toEqual([202, 202, 202]);
  expect(reports.map((report) => report.fromWorker)).toEqual([false, false, false]);
  expect(reports.map((report) => report.payload)).toEqual(
    expect.arrayContaining([
      { application: 'web-app', code: 'unhandled_exception', kind: 'TypeError', screen: 'home' },
      { application: 'web-app', code: 'unhandled_exception', kind: 'unknown', screen: 'home' },
      {
        application: 'web-app',
        code: 'unhandled_exception',
        kind: 'RangeError',
        screen: 'home',
        location: { asset: asset.id, line: 1, column: 1 },
      },
    ]),
  );
  expect(JSON.stringify(reports)).not.toContain('SYNTHETIC_PRIVATE_BROWSER_MARKER');
  for (const telemetryAsset of config.assets.slice(0, 2)) {
    const sourceMap = await request.get(`${telemetryAsset.path}.map`);
    const encodedMap = await request.get(`${telemetryAsset.path}%2Emap`);

    expect(sourceMap.status()).toBe(404);
    expect(encodedMap.status()).toBe(404);
  }
});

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
  const english = await request.get(foundations);
  const spanish = await request.get('/app/es/foundations');

  expect(english.status()).toBe(200);
  expect(spanish.status()).toBe(200);
  const englishHtml = await english.text();
  const spanishHtml = await spanish.text();
  const nonces = [expectSsrNonce(englishHtml, english.headers()), expectSsrNonce(spanishHtml, spanish.headers())];

  for (const path of [foundations, `${foundations}?visit=return`]) {
    const document = await navigateThroughWorker(page, path);
    const html = await document.text();

    nonces.push(expectSsrNonce(html, document.headers()));

    await expect(page.locator('app-root')).not.toHaveAttribute('ngh');
  }

  expect(new Set(nonces).size).toBe(nonces.length);
});
