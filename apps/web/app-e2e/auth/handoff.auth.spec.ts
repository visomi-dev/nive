import { setTimeout as delay } from 'node:timers/promises';

import type { Route } from '@playwright/test';

import {
  authClientHeaders,
  continueAfterSignup,
  expect,
  expectLockedHome,
  logout,
  signup,
  surfacePath,
  test,
} from './support/fixtures';
import { completeShortPin } from './support/short-signup';
import { pin } from './support/welcome';

test(
  'starts the cross-host handoff after the source document loads',
  { tag: '@session' },
  async ({ context, page }) => {
    await signup(page);

    const flow = await context.newPage();
    const startUrl = surfacePath('vault', '/handoff/start');
    const sendUrl = surfacePath('vault', '/handoff/send');
    const imageUrl = surfacePath('vault', '/handoff/load-probe.svg');
    let sourceLoaded = false;
    let loadedBeforeNavigation: boolean | undefined;

    flow.on('load', () => {
      if (flow.url().startsWith(`${startUrl}?`)) {
        sourceLoaded = true;
      }
    });

    flow.on('request', (request) => {
      const url = new URL(request.url());

      if (url.origin + url.pathname === sendUrl) {
        loadedBeforeNavigation ??= sourceLoaded;
      }
    });

    await flow.route(imageUrl, async (route) => {
      // Hold the load event beyond module evaluation to exercise the document lifecycle.
      await delay(500);

      await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
    });

    await flow.route(`${startUrl}?*`, async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const html = body.replace('</main>', `<img alt="" src="${imageUrl}"></main>`);

      await route.fulfill({ response, body: html });
    });

    const image = flow.waitForRequest(imageUrl);

    await flow.goto(`${startUrl}?lang=en&returnTo=%2Fen%2Fwelcome`, { waitUntil: 'commit' });

    await image;

    await continueAfterSignup(flow);

    expect(loadedBeforeNavigation).toBe(true);
  },
);

test(
  'returns to the exact device review after both handoff navigations are interrupted',
  { tag: ['@session', '@devices'] },
  async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const vault = await context.newPage();

      await signup(vault);

      const review = await context.newPage();
      const reviewUrl = surfacePath(
        'app',
        '/en/security/devices/review?requestId=11111111-1111-4111-8111-111111111111',
      );
      const hops = {
        send: surfacePath('app', '/handoff/send'),
        return: surfacePath('auth', '/handoff/return'),
      };
      const attempts = { send: 0, return: 0 };
      let issues = 0;
      let exchanges = 0;

      review.on('request', (request) => {
        const { pathname } = new URL(request.url());

        if (pathname === '/auth/handoff/issue') {
          issues++;
        } else if (pathname === '/api/auth/handoff/exchange') {
          exchanges++;
        }
      });

      for (const hop of ['send', 'return'] as const) {
        await review.route(
          (url) => url.origin + url.pathname === hops[hop],
          async (route) => {
            if (attempts[hop] === 0) {
              // A no-content navigation leaves the source handoff document active.
              await route.fulfill({ status: 204 });
            } else {
              await route.continue();
            }

            attempts[hop]++;
          },
        );
      }

      await review.goto(reviewUrl, { waitUntil: 'commit' });

      // Firefox reports a 204 document request as aborted instead of emitting a response.
      await expect.poll(() => attempts.send).toBe(1);

      const resume = review.getByRole('link', { name: 'Open Nive', exact: true });

      await resume.click();

      await expect.poll(() => attempts.return).toBe(1);

      await resume.click();

      await expect(review).toHaveURL(reviewUrl);

      expect(attempts).toEqual({ send: 2, return: 2 });
      expect([issues, exchanges]).toEqual([1, 1]);

      const response = await review.request.get(surfacePath('app', '/api/auth/session'));
      const session = await response.json();

      expect(session).toMatchObject({ access: 'full' });
    } finally {
      await context.close();
    }
  },
);

test('shows localized handoff progress and refuses an external retry target', { tag: '@session' }, async ({ page }) => {
  const entry = surfacePath('vault', '/handoff/entry.js');
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.emulateMedia({ reducedMotion: 'no-preference' });

  await page.route(entry, async (route) => {
    await paused;

    await route.continue();
  });

  try {
    await page.goto(surfacePath('vault', '/handoff/return?lang=es&returnTo=https%3A%2F%2Fexample.test'), {
      waitUntil: 'commit',
    });

    await expect(page.getByRole('heading', { name: 'Un momento…', exact: true })).toBeVisible();

    const progress = page.getByRole('progressbar', { name: 'Un momento…', exact: true });

    await expect(progress).toBeVisible();

    await expect(progress).toHaveCSS('mask-image', /\/static\/brand\/nive-loader-smil\.svg/);

    await expect(page.getByRole('main').locator('img, svg')).toHaveCount(0);

    await expect(page.locator('html')).toHaveAttribute('lang', 'es');

    await expect(page).toHaveTitle('Un momento… · Nive');
  } finally {
    release();
  }

  await expect(page.getByRole('heading', { name: 'No pudimos continuar', exact: true })).toBeVisible();

  await expect(page.getByRole('link', { name: 'Entrar', exact: true })).toHaveAttribute(
    'href',
    surfacePath('auth', '/es/auth/sign-in?returnTo=%2Fes%2F'),
  );
});

test(
  'drops protected content and navigation across hosts when another tab signs out',
  { tag: '@session' },
  async ({ page, context }) => {
    await signup(page);

    await completeShortPin(page, 'en');

    await page.getByRole('button', { name: 'See my plan', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible({ timeout: 20_000 });

    const note = 'Synthetic expense before sign-out';

    await page.getByRole('button', { name: 'Add expense', exact: true }).click();

    await page.getByLabel('Amount', { exact: true }).fill('85');

    await page.getByLabel('Note (optional)', { exact: true }).fill(note);

    await page.getByRole('button', { name: 'Save expense', exact: true }).click();

    await expect(page.getByText(note, { exact: true })).toBeVisible();

    const account = await context.newPage();
    const auth = await context.newPage();
    const vault = await context.newPage();

    await account.goto(surfacePath('app', '/en/security'));

    await auth.goto(surfacePath('auth', '/en/auth/passkeys/enroll?returnTo=%2Fsecurity'));

    await vault.goto(surfacePath('vault', '/en/home'));

    await expect(account.getByRole('heading', { name: 'Security', exact: true })).toBeVisible();

    await expect(auth.getByRole('heading', { name: 'Add a passkey', exact: true })).toBeVisible();

    await vault.bringToFront();

    await expectLockedHome(vault);

    const locked = vault.getByRole('region', { name: 'Welcome back', exact: true });

    await expect(locked).toBeVisible();

    await expect(vault.getByText(note, { exact: true })).toHaveCount(0);

    await locked.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(vault.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    await expect(vault.getByText(note, { exact: true })).toBeVisible();

    await logout(vault);

    for (const [tab, target, previous, reason] of [
      [account, '/security', 'Security', 'Your session ended'],
      [auth, '/security', 'Add a passkey', 'Your session ended'],
      [page, '/home', 'Home', 'You signed out'],
    ] as const) {
      await tab.bringToFront();

      await tab.evaluate(() => window.dispatchEvent(new Event('focus')));

      await expect(tab.getByRole('heading', { name: reason, exact: true })).toBeVisible();

      await expect(tab.getByRole('heading', { name: previous, exact: true })).toHaveCount(0);

      await expect(tab.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);

      await expect(tab.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute(
        'href',
        surfacePath('auth', `/en/auth/sign-in?${new URLSearchParams({ returnTo: target })}`),
      );
    }

    await expect(page.getByText(note, { exact: true })).toHaveCount(0);
  },
);

test(
  'waits for a changed session and offers retry when the session check fails',
  { tag: '@session' },
  async ({ page, context }) => {
    await signup(page);

    await completeShortPin(page, 'en');

    await page.getByRole('button', { name: 'See my plan', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible({ timeout: 20_000 });

    const surfaces = [
      ['app', '/en/security', 'Security'],
      ['auth', '/en/auth/passkeys/enroll', 'Add a passkey'],
      ['vault', '/en/home', 'Welcome back'],
    ] as const;

    for (const [host, path, title] of surfaces) {
      const tab = await context.newPage();

      try {
        const destination = surfacePath(host, path);

        await tab.goto(destination);

        const heading = tab.getByRole('heading', { name: title, exact: true });
        const signIn = tab.getByRole('link', { name: 'Sign in', exact: true });
        const sessionEndpoint = surfacePath(host, host === 'auth' ? '/auth/session' : '/api/auth/session');

        await expect(heading).toBeVisible();

        await expect(tab).toHaveURL(destination);

        await expect(tab.locator('app-root')).not.toHaveAttribute('ngh');

        const sendChange = () =>
          tab.evaluate(() => {
            const sender = new BroadcastChannel('visomi-auth');

            sender.postMessage('session-changed');
            sender.close();
          });

        let release!: () => void;
        const waiting = new Promise<void>((resolve) => {
          release = resolve;
        });

        await tab.route(
          sessionEndpoint,
          async (route) => {
            await waiting;

            await route.continue();
          },
          { times: 1 },
        );

        try {
          await sendChange();

          await expect(tab.getByRole('status').filter({ hasText: 'Loading…' })).toBeVisible();

          await expect(heading).toHaveCount(0);

          await expect(signIn).toHaveCount(0);

          await expect(tab.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);
        } finally {
          release();
        }

        await expect(heading).toBeVisible();

        await expect(signIn).toHaveCount(0);

        for (const [fail, message] of [
          [(route: Route) => route.fulfill({ status: 503 }), 'Sign-in is temporarily unavailable.'],
          [(route: Route) => route.abort(), "Couldn't connect."],
        ] as const) {
          await tab.route(sessionEndpoint, fail);

          await sendChange();

          await expect(tab.getByRole('status').filter({ hasText: message }), host).toBeVisible();

          await expect(heading).toHaveCount(0);

          await expect(signIn).toHaveCount(0);

          await tab.unroute(sessionEndpoint, fail);

          await tab.getByRole('button', { name: 'Try again', exact: true }).click();

          await expect(heading).toBeVisible();
        }
      } finally {
        await tab.close();
      }
    }
  },
);
