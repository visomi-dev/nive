import { authClientHeaders, expect, signup, surfacePath, test } from './support/fixtures';

test(
  'returns to the exact device review after an interrupted handoff navigation',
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
      const returnUrl = surfacePath('app', '/handoff/return');
      let returns = 0;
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

      await review.route(
        (url) => url.origin + url.pathname === returnUrl,
        async (route) => {
          returns++;

          if (returns === 1) {
            // A no-content navigation leaves the auth handoff document active.
            await route.fulfill({ status: 204 });

            return;
          }

          await route.continue();
        },
      );

      await review.goto(reviewUrl, { waitUntil: 'commit' });

      await expect(review).toHaveURL(reviewUrl, { timeout: 10_000 });

      expect([returns, issues, exchanges]).toEqual([2, 1, 1]);

      const response = await review.request.get(surfacePath('app', '/api/auth/session'));
      const session = await response.json();

      expect(session).toMatchObject({ access: 'full' });
    } finally {
      await context.close();
    }
  },
);
