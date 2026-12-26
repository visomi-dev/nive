import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { workspaceRoot } from '@nx/devkit';
import type { Route } from '@playwright/test';

import {
  authClientHeaders,
  continueAfterSignup,
  expect,
  expectLockedHome,
  logout,
  passkeyEntry,
  signInDestination,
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

    await expect(flow.locator('main a, main h1, main progress, main svg')).toHaveCount(0);

    await expect(flow.getByRole('status')).toHaveText('One moment…');

    await expect(flow.getByRole('status')).toHaveCSS('clip-path', 'inset(50%)');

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

      const resume = review.getByRole('link', { name: 'Sign in', exact: true });
      const restart = surfacePath(
        'auth',
        `/en/auth/sign-in?${new URLSearchParams({ returnTo: new URL(reviewUrl).pathname + new URL(reviewUrl).search })}`,
      );

      await expect(resume).toHaveCount(0);

      await expect(resume).toHaveAttribute('href', restart, { timeout: 10_000 });

      await resume.click();

      await expect.poll(() => attempts.return).toBe(1);

      await expect(resume).toHaveCount(0);

      await expect(resume).toHaveAttribute('href', restart, { timeout: 10_000 });

      await resume.click();

      await expect(review).toHaveURL(reviewUrl);

      expect(attempts).toEqual({ send: 3, return: 2 });
      expect([issues, exchanges]).toEqual([2, 1]);

      const response = await review.request.get(surfacePath('app', '/api/auth/session'));
      const session = await response.json();

      expect(session).toMatchObject({ access: 'full' });
    } finally {
      await context.close();
    }
  },
);

test(
  'paints only the canvas and immediately offers a safe restart on failure',
  { tag: '@session' },
  async ({ page }) => {
    const entry = surfacePath('vault', '/handoff/entry.js');
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });

    await page.route(entry, async (route) => {
      await paused;

      await route.continue();
    });

    try {
      await page.goto(surfacePath('vault', '/handoff/return?lang=es&returnTo=https%3A%2F%2Fexample.test'), {
        waitUntil: 'commit',
      });

      await expect(page.locator('main a, main h1, main img, main svg, main progress')).toHaveCount(0);

      await expect(page.getByRole('status')).toHaveText('Un momento…');

      await expect(page.getByRole('status')).toHaveCSS('clip-path', 'inset(50%)');

      await expect(page.locator('html')).toHaveAttribute('lang', 'es');

      await expect(page).toHaveTitle('Un momento… · Nive');
    } finally {
      release();
    }

    await expect(page.getByRole('heading', { name: 'No pudimos continuar', exact: true })).toBeFocused({
      timeout: 2000,
    });

    await expect(page.getByRole('link', { name: 'Entrar', exact: true })).toHaveAttribute(
      'href',
      surfacePath('auth', '/es/auth/sign-in?returnTo=%2Fes%2F'),
    );
  },
);

test('offers sign-in immediately after the issue request fails', { tag: '@session' }, async ({ page }) => {
  await signup(page);

  const issue = surfacePath('auth', '/auth/handoff/issue');

  await page.route(issue, (route) => route.fulfill({ status: 503 }));

  const failed = page.waitForResponse(issue);

  await page.goto(surfacePath('auth', '/en/auth/sign-in?returnTo=%2Fwelcome'), { waitUntil: 'commit' });

  const response = await failed;

  expect(response.status()).toBe(503);

  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute(
    'href',
    surfacePath('auth', '/en/auth/sign-in?returnTo=%2Fen%2Fwelcome'),
    { timeout: 2_000 },
  );
});

test('offers sign-in when the handoff script never finishes loading', { tag: '@session' }, async ({ page }) => {
  await page.clock.install();

  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(surfacePath('vault', '/handoff/entry.js'), async (route) => {
    await hold;

    await route.continue().catch(() => undefined);
  });

  try {
    await page.goto(surfacePath('vault', '/handoff/start?lang=en'), { waitUntil: 'commit' });

    await expect(page.getByRole('status')).toHaveText('One moment…');

    const restart = page.getByRole('link', { name: 'Sign in', exact: true });

    await expect(restart).toHaveCount(0);

    await page.clock.fastForward(8_000);

    await expect(restart).toHaveAttribute('href', surfacePath('auth', '/en/auth/sign-in?returnTo=%2Fen%2F'));
  } finally {
    release();
  }
});

test('restarts with a fresh code when the first exchange response hangs', { tag: '@session' }, async ({ page }) => {
  await signup(page);

  const exchanged: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let consumed!: (status: number) => void;
  const firstCodeConsumed = new Promise<number>((resolve) => {
    consumed = resolve;
  });

  await page.route(surfacePath('vault', '/api/auth/handoff/exchange'), async (route) => {
    exchanged.push(route.request().postDataJSON().code);

    if (exchanged.length === 1) {
      // The server consumes the code, while the browser stays on the return document.
      const response = await route.fetch();

      consumed(response.status());

      await held;

      await route.fulfill({ response }).catch(() => undefined);
    } else {
      await route.continue();
    }
  });

  try {
    await page.goto(surfacePath('auth', '/en/auth/sign-in?returnTo=%2Fen%2Fwelcome'), { waitUntil: 'commit' });

    const firstStatus = await firstCodeConsumed;

    expect(firstStatus).toBe(200);

    const signIn = page.getByRole('link', { name: 'Sign in', exact: true });

    await expect(signIn).toHaveCount(0);

    await expect(signIn).toHaveAttribute('href', surfacePath('auth', '/en/auth/sign-in?returnTo=%2Fen%2Fwelcome'), {
      timeout: 10_000,
    });

    expect(new URL(page.url()).hash).toBe('');

    await signIn.click();

    await continueAfterSignup(page);

    expect(exchanged).toHaveLength(2);
    expect(exchanged[1]).not.toBe(exchanged[0]);
  } finally {
    release();
  }
});

for (const [scheme, canvas] of [
  ['light', 'rgb(237, 242, 239)'],
  ['dark', 'rgb(12, 19, 17)'],
] as const) {
  test(
    `matches the ${scheme} canvas across the handoff and the delayed auth and vault startup shells`,
    {
      tag: ['@session', '@shell'],
    },
    async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });

      const body = page.locator('body');

      let resumeEntry!: () => void;
      const entry = new Promise<void>((resolve) => {
        resumeEntry = resolve;
      });

      await page.route(surfacePath('vault', '/handoff/entry.js'), async (route) => {
        await entry;

        await route.continue().catch(() => undefined);
      });

      try {
        await page.goto(surfacePath('vault', '/handoff/start?lang=en'), { waitUntil: 'commit' });

        await expect(body).toHaveCSS('background-color', canvas);

        await expect(page.locator('main a, main h1, main progress, main svg')).toHaveCount(0);

        // Leave the handoff document before releasing its entry.
        await page.goto('about:blank');
      } finally {
        resumeEntry();
      }

      // Serve the compiled CSR shell with its original response headers and delay module startup.
      await page.route(/\/(?:main|polyfills)(?:-[A-Z0-9]+)?\.js$/i, (route) => route.abort());

      const auth = surfacePath('auth', passkeyEntry ? '/en/auth/sign-in/other' : '/en/auth/sign-in');

      await page.route(auth, async (route) => {
        const response = await route.fetch();
        const rendered = await response.text();
        const index = await readFile(join(workspaceRoot, 'dist/apps/web/auth/browser/en/index.csr.html'), 'utf8');
        const shell = index.match(/<body\b[^>]*>[\s\S]*<\/body>/i)?.[0];
        const nonce = response.headers()['content-security-policy']?.match(/'nonce-([^']+)'/)?.[1];

        if (!shell || !nonce) {
          throw new Error('Expected the compiled auth shell and a nonce.');
        }

        const startupBody = shell.replaceAll('__VISOMI_CSP_NONCE__', nonce);

        await route.fulfill({ response, body: rendered.replace(/<body\b[^>]*>[\s\S]*<\/body>/i, () => startupBody) });
      });

      for (const url of [auth, surfacePath('vault', '/en/personal')]) {
        await page.goto(url);

        const startup = page.locator('.document-startup-loader');

        await expect(body).toHaveCSS('background-color', canvas);

        await expect(startup).toHaveCSS('animation-delay', '2.2s');

        await expect(startup).toBeHidden();

        await expect(startup).toBeVisible({ timeout: 3500 });

        await expect(startup.locator('.ui-loader')).toHaveCSS('mask-image', /nive-loader-still/);
      }
    },
  );
}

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
        reason === 'You signed out'
          ? signInDestination('en', target, true)
          : surfacePath('auth', `/en/auth/sign-in?${new URLSearchParams({ returnTo: target })}`),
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
