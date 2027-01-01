import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { workspaceRoot } from '@nx/devkit';
import type { Locator, Page, Route, TestInfo } from '@playwright/test';
import { legacyVaultProduct, vaultLocalKey } from '@visomi-stack/shared-db';

import { expect, signup, surfacePath, test } from './support/fixtures';

test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, reducedMotion: 'reduce' });

type Screen = {
  area: string;
  url: string;
  endpoint: RegExp;
  heading: string;
  content: Locator;
  response?: object;
};

type Scenario = 'short' | 'long' | 'failure';

const shotDirectory = process.env['LOADING_SCREENSHOT_DIR'];
const tenantId = '11111111-1111-4111-8111-111111111111';
const scopeId = '22222222-2222-4222-8222-222222222222';
const invitation = new URLSearchParams({ tenantId, scopeId, id: randomUUID(), secret: 'A'.repeat(43) });
const accountOutput = join(workspaceRoot, 'dist/apps/web/app/browser/en');

async function capture(page: Page, area: string, theme: string, state: string): Promise<void> {
  if (!shotDirectory) {
    return;
  }

  const width = page.viewportSize()?.width;
  const size = width === 390 ? '' : `-${width}`;

  await page.screenshot({ path: `${shotDirectory}/${area}-${theme}-${state}${size}.png` });
}

async function observeLayout(page: Page) {
  await page.evaluate(() => {
    if (!PerformanceObserver.supportedEntryTypes.includes('layout-shift')) {
      return;
    }

    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const shift = entry as PerformanceEntry & {
          value: number;
          sources: { node: Node | null; previousRect: DOMRectReadOnly; currentRect: DOMRectReadOnly }[];
        };

        performance.measure('delayed-loading-layout-shift', {
          start: entry.startTime,
          duration: 0,
          detail: {
            value: shift.value,
            elements: shift.sources.map(({ node, previousRect, currentRect }) => ({
              node: node?.nodeName,
              parent: node?.parentElement?.nodeName,
              from: [previousRect.x, previousRect.y],
              to: [currentRect.x, currentRect.y],
            })),
          },
        });
      }
    });

    observer.observe({ type: 'layout-shift' });
  });
}

async function checkWait(page: Page, screen: Screen, theme: string, scenario: Scenario) {
  // Force a new navigation even when repeating the same invitation link.
  await page.goto('about:blank');

  let requested!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => (requested = resolve));
  const pending = new Promise<void>((resolve) => (release = resolve));

  await page.route(screen.endpoint, async (route) => {
    requested();

    await pending;

    if (scenario === 'failure') {
      await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
    } else if (screen.response) {
      await route.fulfill({ json: screen.response });
    } else {
      await route.continue();
    }
  });

  const title = page.getByRole('heading', { name: screen.heading, exact: true });
  const loader = page.locator('[data-loading-skeleton]');
  const privacy =
    screen.area === 'household-join'
      ? page.getByRole('main').getByRole('link', { name: 'Privacy', exact: true })
      : null;
  const positions = async () => {
    const headingBox = await title.boundingBox();
    const privacyBox = await privacy?.boundingBox();

    return { headingBox, privacyBox };
  };
  let initial;

  try {
    await page.goto(screen.url, { waitUntil: 'domcontentloaded' });

    await started;

    await expect(title).toBeVisible();

    await expect(loader).toHaveCount(0);

    await expect(page.locator('app-loading-skeleton [aria-busy="true"]')).toBeAttached();

    // Each weight downloads on first use; load them all so only the loader can move the page.
    await page.evaluate(async () => {
      await Promise.all([...document.fonts].map((font) => font.load()));
    });

    if (privacy) {
      await expect(privacy).toBeVisible();
    }

    const pendingPositions = await positions();

    initial = pendingPositions;

    await observeLayout(page);

    if (scenario === 'long') {
      await capture(page, screen.area, theme, 'before');

      await expect(loader).toBeVisible({ timeout: 3500 });

      await expect(loader.getByRole('status')).toHaveText('Loading…');

      const during = await positions();

      expect(during).toEqual(initial);

      await capture(page, screen.area, theme, 'after');
    }
  } finally {
    release();
  }

  if (scenario === 'failure') {
    await expect(page.getByRole('alert')).toContainText(/try again|couldn.t|unavailable/i, { timeout: 1800 });

    await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();

    await capture(page, screen.area, theme, 'failure');
  } else {
    await expect(screen.content).toBeVisible();
  }

  await expect(loader).toHaveCount(0);

  const settled = await positions();

  expect(settled).toEqual(initial);

  const shifts = await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

    return performance
      .getEntriesByName('delayed-loading-layout-shift')
      .map((entry) => (entry as PerformanceMeasure).detail);
  });

  expect.soft(shifts).toEqual([]);

  await page.unroute(screen.endpoint);
}

async function sessionsChunk(): Promise<string> {
  const files = await readdir(accountOutput);

  for (const file of files) {
    if (!/^chunk-.*\.js$/.test(file)) {
      continue;
    }

    const source = await readFile(join(accountOutput, file), 'utf8');

    if (source.includes('app-sessions')) {
      return `/app/en/${file}`;
    }
  }

  throw new Error('The Sessions chunk was not found in the Account browser build.');
}

async function serveAccountShell(route: Route) {
  const response = await route.fetch();
  const rendered = await response.text();
  const index = await readFile(join(accountOutput, 'index.csr.html'), 'utf8');
  const shell = index.match(/<body\b[^>]*>[\s\S]*<\/body>/i)?.[0];
  const nonce = response.headers()['content-security-policy']?.match(/'nonce-([^']+)'/)?.[1];

  if (!shell || !nonce) {
    throw new Error(`Expected the built Account shell and a nonce from the gateway (HTTP ${response.status()}).`);
  }

  const body = shell
    .replaceAll('__VISOMI_CSP_NONCE__', nonce)
    .replaceAll(/(<script\b[^>]*\ssrc=")(?!\/)([^"]+)"/gi, '$1/app/en/$2"');

  await route.fulfill({ response, body: rendered.replace(/<body\b[^>]*>[\s\S]*<\/body>/i, () => body) });
}

function startupLayout(page: Page) {
  return page.evaluate(() => ({
    mains: document.querySelectorAll('main').length,
    headings: Array.from(document.querySelectorAll('h1'), (heading) => heading.textContent?.trim()),
    height: document.documentElement.scrollHeight,
  }));
}

async function checkStartup(page: Page, info: TestInfo, delivery: 'server-rendered' | 'client-shell', failed: boolean) {
  const url = surfacePath('app', '/app/en/security/sessions');
  const origin = new URL(url).origin;
  const chunk = await sessionsChunk();
  const routeChunk = (candidate: URL) => candidate.origin === origin && candidate.pathname === chunk;
  let startBootstrap!: () => void;
  let finishChunk!: () => void;
  const bootstrap = new Promise<void>((resolve) => (startBootstrap = resolve));
  const pendingChunk = new Promise<void>((resolve) => (finishChunk = resolve));

  if (delivery === 'client-shell') {
    const landing = surfacePath('app', '/app/en/account');

    await page.goto(landing);

    await expect(page).toHaveURL(landing);

    await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();

    await page.route(url, serveAccountShell);
  }

  await page.route(
    (candidate) => candidate.origin === origin && /^\/app\/en\/main-[^/]+\.js$/.test(candidate.pathname),
    async (route) => {
      await bootstrap;

      await route.continue();
    },
  );

  await page.route(routeChunk, async (route) => {
    await pendingChunk;

    if (failed) {
      await route.abort();
    } else {
      await route.continue();
    }
  });

  const loader = page.locator('app-page-loader .page-loader-indicator');
  const title = delivery === 'server-rendered' ? 'Sessions' : 'Nive';
  let before;
  let during;

  try {
    await page.goto(url, { waitUntil: 'commit' });

    if (delivery === 'server-rendered') {
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    } else {
      await expect(page.locator('.document-startup-loader')).toBeAttached();
    }

    const initialLayout = await startupLayout(page);

    before = initialLayout;

    expect(before).toMatchObject(
      delivery === 'server-rendered' ? { mains: 1, headings: [title] } : { mains: 0, headings: [] },
    );

    const requested = page.waitForRequest((request) => routeChunk(new URL(request.url())));

    startBootstrap();

    await requested;

    await expect(loader).toBeVisible({ timeout: 4000 });

    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();

    const waitingLayout = await startupLayout(page);

    during = waitingLayout;

    if (delivery === 'server-rendered') {
      expect.soft(during).toEqual(before);
    } else {
      expect(during).toMatchObject({ mains: 1, headings: [title] });
    }
  } finally {
    startBootstrap();
    finishChunk();
  }

  const alert = page
    .locator('[aria-live="assertive"], [role="alert"]')
    .filter({ hasText: 'Reload the page to try again.' });
  let alertTop: number | undefined;

  if (failed) {
    await expect(alert).toBeVisible();

    const box = await alert.boundingBox();

    alertTop = box?.y;

    await expect.soft(alert).toBeInViewport({ ratio: 1 });
  } else {
    await expect(page.getByRole('heading', { name: 'Current session', exact: true })).toBeVisible();
  }

  await expect(loader).toHaveCount(0);

  const settled = await startupLayout(page);

  await info.attach('account-startup-layout', {
    body: JSON.stringify({ before, during, settled, alertTop }, null, 2),
    contentType: 'application/json',
  });

  if (failed) {
    await page.setViewportSize({ width: 390, height: 844 });

    await expect(alert).toBeInViewport({ ratio: 1 });

    await page.unroute(routeChunk);

    const update = page.getByRole('button', { name: 'Update', exact: true });

    await update.click();

    await expect(page).toHaveURL(url);

    await expect(page.getByRole('heading', { name: 'Current session', exact: true })).toBeVisible();

    return;
  }

  expect(settled).toMatchObject({ mains: 1, headings: ['Sessions'] });

  if (delivery === 'server-rendered') {
    expect(settled.height).toBe(before.height);
  }
}

test.describe('light account startup', () => {
  test.use({ colorScheme: 'light' });

  for (const delivery of ['server-rendered', 'client-shell'] as const) {
    for (const outcome of ['delayed chunk', 'failed chunk'] as const) {
      test(`${delivery} with a ${outcome}`, { tag: '@session' }, async ({ page }, info) => {
        await signup(page);

        await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');

        await checkStartup(page, info, delivery, outcome === 'failed chunk');
      });
    }
  }
});

for (const theme of ['light', 'dark'] as const) {
  test.describe(theme, () => {
    test.use({ colorScheme: theme });

    test(
      'shows progress only for slow account and Household requests',
      { tag: ['@session', '@household'] },
      async ({ page }) => {
        await signup(page);

        await expect(page.locator('html')).toHaveCSS('color-scheme', theme);

        const household: Screen = {
          area: 'household-join',
          url: surfacePath('vault', `/app/en/household/invite#${invitation}`),
          endpoint: /\/devices\/household\/invites\/[^/]+\/enrollment$/,
          heading: 'You’re invited to a Household',
          content: page.getByRole('button', { name: 'Accept invitation' }),
          response: {
            expiresAt: '2099-01-01T00:00:00Z',
            key: { ...vaultLocalKey({ tenantId, scopeId, product: legacyVaultProduct }), generation: 1 },
          },
        };
        const screens: Screen[] = [
          {
            area: 'account-sessions',
            url: surfacePath('app', '/app/en/security/sessions'),
            endpoint: /\/api\/auth\/sessions$/,
            heading: 'Sessions',
            content: page.getByRole('heading', { name: 'Current session', exact: true }),
          },
          household,
        ];

        for (const screen of screens) {
          for (const scenario of ['short', 'long', 'failure'] as const) {
            await test.step(`${screen.area} ${scenario}`, () => checkWait(page, screen, theme, scenario));
          }
        }

        await page.setViewportSize({ width: 1366, height: 768 });

        await test.step('household-join long on desktop', () => checkWait(page, household, theme, 'long'));
      },
    );
  });
}

async function checkPrivacyAfterLoading(page: Page, path: string, endpoint: string, loading: string, label: string) {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));

  await page.route(endpoint, async (route) => {
    await pending;

    await route.continue();
  });

  const privacy = page.locator('app-auth-shell app-privacy-link a');

  try {
    await page.goto(path);

    await expect(page.getByRole('main').getByText(loading, { exact: true })).toBeAttached();

    await expect(privacy).toHaveCSS('visibility', 'hidden');
  } finally {
    release();
  }

  await expect(page.getByLabel(label, { exact: true })).toBeEditable();

  return privacy;
}

test('reveals Privacy once reauthentication is ready', { tag: '@session' }, async ({ page }) => {
  await signup(page);

  const privacy = await checkPrivacyAfterLoading(
    page,
    '/app/en/auth/reauthenticate',
    '**/api/auth/methods',
    'Loading…',
    'Current password',
  );

  await expect(privacy).toBeVisible();
});

test('reveals Privacy once passkey recovery is ready', { tag: '@session' }, async ({ page }) => {
  const privacy = await checkPrivacyAfterLoading(
    page,
    '/app/en/passkey/recovery',
    '**/api/auth/session',
    'Loading page…',
    'Email address',
  );

  await expect(privacy).toBeVisible();
});
