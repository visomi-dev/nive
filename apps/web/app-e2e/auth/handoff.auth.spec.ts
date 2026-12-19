import { setTimeout as delay } from 'node:timers/promises';

import { authClientHeaders, continueAfterSignup, expect, signup, surfacePath, test } from './support/fixtures';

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
