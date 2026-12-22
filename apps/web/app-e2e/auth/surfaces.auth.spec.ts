import { expect, signup, surfacePath, test } from './support/fixtures';

test(
  'shares one revocable session across the auth, account, and vault hosts',
  { tag: '@session' },
  async ({ page, context }) => {
    for (const [path, returnTo] of [
      [surfacePath('app', '/en/account'), '/account'],
      [surfacePath('vault', '/en/home'), '/home'],
    ]) {
      const redirect = await context.request.get(path, { maxRedirects: 0 });

      expect(redirect.status()).toBe(302);
      const signIn = new URL(redirect.headers()['location']);

      expect(signIn.origin + signIn.pathname).toBe(surfacePath('auth', '/en/auth/sign-in'));
      expect(signIn.searchParams.get('returnTo')).toBe(returnTo);
    }

    await signup(page);

    await page.goto(surfacePath('app', '/en/account'));

    await expect(page.getByRole('heading', { name: 'Account', exact: true, level: 1 })).toBeVisible();

    const sessionUrls = [
      surfacePath('auth', '/auth/session'),
      surfacePath('app', '/api/auth/session'),
      surfacePath('vault', '/api/auth/session'),
    ];
    const sessions = async () => {
      const responses = await Promise.all(sessionUrls.map((url) => context.request.get(url)));

      return Promise.all(responses.map((response) => response.json()));
    };
    const [auth, app, vault] = await sessions();

    expect(auth.authenticated).toBe(true);
    expect([app.user.id, vault.user.id]).toEqual([auth.user.id, auth.user.id]);

    await expect(page.locator('iframe')).toHaveCount(0);

    const accountNav = page.getByRole('navigation', { name: 'Primary navigation' });

    await expect(accountNav.getByRole('link', { name: 'Open Nive', exact: true })).toHaveAttribute(
      'href',
      surfacePath('vault', '/en/home'),
    );

    await accountNav.getByRole('button', { name: 'Sign out', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('auth', '/en/auth/sign-in'));

    const signedOut = await sessions();

    expect(signedOut.map(({ authenticated }) => authenticated)).toEqual([false, false, false]);
  },
);

test('signs out once when clicked before account hydration finishes', { tag: '@session' }, async ({ page }) => {
  await signup(page);

  const account = surfacePath('app', '/en/account');
  const origin = new URL(account).origin;
  const logout = surfacePath('app', '/api/auth/logout');
  let requests = 0;

  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url() === logout) {
      requests++;
    }
  });

  // Observe native click listener registration on the account host.
  await page.addInitScript((accountOrigin) => {
    if (location.origin !== accountOrigin) {
      return;
    }

    const addEventListener = EventTarget.prototype.addEventListener;

    EventTarget.prototype.addEventListener = function (this: EventTarget, type, listener, options) {
      addEventListener.call(this, type, listener, options);

      if (type === 'click' && this instanceof HTMLButtonElement) {
        this.setAttribute('data-test-click-listener', '');
      }
    };
  }, origin);

  let layoutRequested!: () => void;
  const layout = new Promise<void>((resolve) => {
    layoutRequested = resolve;
  });
  let release!: () => void;
  const hydration = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.clock.install();

  await page.route(
    (url) => url.origin === origin && /^\/en\/chunk-[^/]+\.js$/.test(url.pathname),
    async (route) => {
      const response = await route.fetch();

      const script = await response.text();

      if (script.includes('app-authenticated-layout')) {
        layoutRequested();

        await hydration;
      }

      await route.fulfill({ response });
    },
  );

  try {
    await page.goto(account, { waitUntil: 'commit' });

    await layout;

    const now = await page.evaluate(() => Date.now());

    // Let the lazy layout attach its listeners while its scheduled render is paused.
    await page.clock.pauseAt(now + 1000);

    release();

    const signOut = page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('button', {
      name: 'Sign out',
      exact: true,
    });

    await expect(signOut).toHaveAttribute('data-test-click-listener', '');

    await signOut.click();

    await signOut.click();

    expect(requests).toBe(0);
  } finally {
    release();

    await page.clock.resume();
  }

  await expect.poll(() => requests, { message: 'POST /logout after the render completes' }).toBe(1);

  await expect(page).toHaveURL(surfacePath('auth', '/en/auth/sign-in'));

  expect(requests).toBe(1);
});
