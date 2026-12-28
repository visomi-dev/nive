import { test, expect } from '@playwright/test';

import { browserConsentKey } from '@visomi-stack/web-shared-observability';

const area = { tag: ['@telemetry', '@consent', '@gateway'] };

test.beforeEach(async ({ page }) => {
  // A saved choice exercises initial document performance without collecting before opt-in.
  await page.addInitScript((key) => localStorage.setItem(key, 'accept:0-0-0-1'), browserConsentKey);
});

test(
  'measures real page performance without exporting URLs, attribution or browser identifiers',
  area,
  async ({ page }) => {
    const reports: { payload: Record<string, unknown>; status: number; headers: Record<string, string> }[] = [];
    const scripts: Promise<number>[] = [];
    const visitsRequests: string[] = [];

    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;

      if (path.startsWith('/telemetry/visits') || path.startsWith('/_astro/visit-analytics.')) {
        visitsRequests.push(path);
      }
    });

    page.on('response', (response) => {
      if (response.request().resourceType() === 'script') {
        scripts.push(response.body().then((body) => body.length));
      }
    });

    await page.route('**/telemetry/performance', async (route) => {
      const response = await route.fetch();

      reports.push({
        payload: route.request().postDataJSON(),
        status: response.status(),
        headers: route.request().headers(),
      });

      await route.fulfill({ response });
    });

    const usage = page.waitForResponse((response) => response.url().endsWith('/telemetry/activity'));

    await page.goto('/en/?secret=SYNTHETIC_PRIVATE_PERFORMANCE');

    await expect
      .poll(() =>
        reports.flatMap((report) => report.payload.measurements as { name: string }[]).map(({ name }) => name),
      )
      .toEqual(expect.arrayContaining(['load', 'ttfb', 'fcp']));

    const activity = await usage;

    expect(activity.status()).toBe(202);
    expect(activity.request().postDataJSON()).toEqual({ kind: 'usage', event: 'site_opened' });

    const sizes = await Promise.all(scripts);

    expect(sizes).toHaveLength(4);
    expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThan(65536);
    expect(visitsRequests).toEqual(['/telemetry/visits/config']);

    for (const report of reports) {
      expect(report.status).toBe(202);
      expect(Object.keys(report.payload).sort()).toEqual(['application', 'measurements', 'screen']);
      expect(report.payload.application).toBe('web-site');
      expect(report.payload.screen).toBe('home');
      expect(report.headers).not.toHaveProperty('cookie');
      expect(report.headers).not.toHaveProperty('referer');
      for (const measurement of report.payload.measurements as { name: string; value: number }[]) {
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
  const reports: { payload: Record<string, unknown>; status: number }[] = [];

  await page.route('**/telemetry/errors', async (route) => {
    const response = await route.fetch();

    reports.push({ payload: route.request().postDataJSON(), status: response.status() });

    await route.fulfill({ response });
  });

  const configuration = page.waitForResponse((response) => response.url().endsWith('/telemetry/config'));

  await page.goto('/en/ui/');

  const response = await configuration;
  const config = await response.json();
  const asset = config.assets.find((entry: { path: string }) => entry.path.startsWith('/_astro/'));

  expect(response.status()).toBe(200);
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
    window.dispatchEvent(
      new ErrorEvent('error', {
        error: new RangeError('SYNTHETIC_PRIVATE_BROWSER_MARKER'),
        filename: window.location.origin + telemetryAsset.path,
        lineno: 1,
        colno: 1,
      }),
    );
  }, asset);

  await expect.poll(() => reports.length).toBe(3);

  expect(reports.map((report) => report.status)).toEqual([202, 202, 202]);
  expect(reports.map((report) => report.payload)).toEqual(
    expect.arrayContaining([
      { application: 'web-site', code: 'unhandled_exception', kind: 'TypeError', screen: 'ui' },
      { application: 'web-site', code: 'unhandled_rejection', kind: 'unknown', screen: 'ui' },
      {
        application: 'web-site',
        code: 'unhandled_exception',
        kind: 'RangeError',
        screen: 'ui',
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

test('keeps site telemetry out of the shared-origin app during a round trip', area, async ({ page }) => {
  await page.addInitScript(() => {
    const audit = { siteListeners: [] as string[], beacons: [] as string[], documentId: crypto.randomUUID() };

    Object.defineProperty(window, 'telemetryBoundary', { value: audit });
    const addListener = window.addEventListener.bind(window);
    const sendBeacon = navigator.sendBeacon.bind(navigator);

    window.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (['error', 'unhandledrejection'].includes(type) && new Error().stack?.includes('/_astro/')) {
        audit.siteListeners.push(type);
      }

      addListener(type, listener, options);
    }) as typeof window.addEventListener;
    navigator.sendBeacon = (url, data) => {
      audit.beacons.push(new URL(url, location.href).pathname);

      return sendBeacon(url, data);
    };
  });

  const inspect = () =>
    page.evaluate(() => {
      const audit = Reflect.get(window, 'telemetryBoundary');

      return {
        ...audit,
        siteScripts: [...document.scripts].filter((script) => script.src.includes('/_astro/')).length,
      } as { siteListeners: string[]; beacons: string[]; documentId: string; siteScripts: number };
    });
  const appRequests: string[] = [];

  page.on('request', (request) => {
    if (!new URL(page.url()).pathname.startsWith('/app/')) {
      return;
    }

    const path = new URL(request.url()).pathname;

    if (path.startsWith('/telemetry/') || path.startsWith('/_astro/')) {
      appRequests.push(path);
    }
  });

  const active = page.waitForResponse('**/telemetry/config');

  await page.goto('/en/');

  await active;

  await expect
    .poll(async () => {
      const { siteListeners } = await inspect();

      return siteListeners;
    })
    .toEqual(expect.arrayContaining(['error', 'unhandledrejection']));

  const site = await inspect();

  expect(site.siteScripts).toBeGreaterThan(0);

  await page.locator('[data-site-header]').getByRole('link', { name: 'Create my account', exact: true }).click();

  await expect(page).toHaveURL(/\/app\/en\/passkey\/sign-up$/);

  await expect(page.locator('[data-theme-switcher]')).toBeEnabled();

  await page.evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('Synthetic telemetry boundary') }));
    window.dispatchEvent(
      new PromiseRejectionEvent('unhandledrejection', {
        promise: Promise.resolve(),
        reason: new Error('Synthetic telemetry boundary'),
      }),
    );
  });

  const app = await inspect();

  expect(app.documentId).not.toBe(site.documentId);
  expect(app.siteScripts).toBe(0);
  expect(app.siteListeners).toEqual([]);
  expect(app.beacons).toEqual([]);
  expect(appRequests).toEqual([]);

  const returned = page.waitForResponse('**/telemetry/config');

  await page
    .locator('header a')
    .filter({ has: page.locator('app-brand-mark') })
    .click();

  await expect(page).toHaveURL(/\/en\/$/);

  await returned;

  const returnedSite = await inspect();

  expect(returnedSite.documentId).not.toBe(app.documentId);
});
