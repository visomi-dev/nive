import { expect, signInDestination, signup, surfacePath, test } from './support/fixtures';

test(
  'serves signed-in auth entry routes without a blank 404',
  { tag: ['@session', '@sign-up'] },
  async ({ page, context }) => {
    await signup(page);

    for (const locale of ['es', 'en']) {
      for (const path of [
        'sign-up',
        'sign-up/other',
        'sign-in',
        'sign-in/other',
        'sign-up/password',
        'sign-in/password',
        'sign-in/verify',
        'verify-email',
        'recovery/enroll',
        'device-approval',
      ]) {
        const response = await context.request.get(surfacePath('auth', `/${locale}/auth/${path}`), { maxRedirects: 4 });
        const body = await response.body();
        const target = new URL(response.url());

        expect(response.status(), `${locale}/auth/${path} returned ${body.length} body bytes`).toBe(200);
        expect(target.origin + target.pathname).toBe(surfacePath('vault', '/handoff/start'));
        expect(target.searchParams.get('returnTo')).toBe(`/${locale}/home`);
      }

      // Password reset and recovery stay available to a signed-in person; the server asks for the authenticator.
      for (const path of [
        'forgot-password',
        'reset-password',
        'recovery',
        'recovery/verify',
        'google/link',
        'reauthenticate',
      ]) {
        const response = await context.request.get(surfacePath('auth', `/${locale}/auth/${path}`), { maxRedirects: 0 });
        const html = await response.text();

        expect(response.status()).toBe(200);
        expect(html).toMatch(/<h1\b/);
      }
    }

    for (const [requested, surface, target] of [
      ['/security', 'app', '/es/security'],
      ['/es/welcome', 'vault', '/es/welcome'],
      ['/account', 'app', '/es/account'],
      // Home sends an account without a vault to Welcome.
      ['https://external.example.test', 'vault', '/es/welcome'],
      ['//external.example.test', 'vault', '/es/welcome'],
    ] as const) {
      await page.goto(surfacePath('auth', `/es/auth/sign-up?${new URLSearchParams({ returnTo: requested })}`), {
        waitUntil: 'commit',
      });

      await expect(page).toHaveURL(surfacePath(surface, target));

      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    }
  },
);

test(
  'redirects protected app and vault routes matched by Angular to auth',
  { tag: '@session' },
  async ({ context }) => {
    for (const [surface, path, returnTo] of [
      ['app', '/en/%61ccount', '/account'],
      ['vault', '/en/%68ome', '/home'],
    ] as const) {
      const response = await context.request.get(surfacePath(surface, path), { maxRedirects: 0 });
      const body = await response.body();
      const target = surfacePath('auth', `/en/auth/sign-in?${new URLSearchParams({ returnTo })}`);

      expect.soft(response.status(), `${surface} returned ${body.length} body bytes`).toBe(302);
      expect.soft(response.headers()['location']).toBe(target);
    }
  },
);

test('renders visible not-found pages on every host', { tag: '@session' }, async ({ page }) => {
  for (const surface of ['auth', 'app', 'vault', 'site'] as const) {
    const response = await page.goto(surfacePath(surface, '/es/unknown-page'));

    expect(response?.status()).toBe(404);

    await expect(page.getByRole('heading', { name: 'Página no encontrada', level: 1 })).toBeVisible();
  }
});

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

    await expect(page).toHaveURL(signInDestination());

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

  let release!: () => void;
  const hydration = new Promise<void>((resolve) => {
    release = resolve;
  });

  // Angular consumes the root hydration annotation before the lazy layout finishes loading.
  await page.route(
    (url) => url.origin === origin && /^\/en\/main-[^/]+\.js$/.test(url.pathname),
    async (route) => {
      await hydration;

      await route.continue();
    },
  );

  try {
    await page.goto(account, { waitUntil: 'commit' });

    const signOut = page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('button', {
      name: 'Sign out',
      exact: true,
    });

    await expect(page.locator('app-root')).toHaveAttribute('ngh');

    await expect(signOut).toBeVisible();

    await signOut.click();

    await signOut.click();

    expect(requests).toBe(0);
  } finally {
    release();
  }

  await expect.poll(() => requests, { message: 'POST /logout after the render completes' }).toBe(1);

  await expect(page).toHaveURL(signInDestination());

  expect(requests).toBe(1);
});

for (const locale of ['en', 'es'] as const) {
  test(
    `redirects anonymous ${locale} sign-up to the vault with only an allowed return`,
    { tag: '@sign-up' },
    async ({ context }) => {
      for (const [requested, expected] of [
        ['/vault/words', '?returnTo=%2Fvault%2Fwords'],
        ['https://outside.example.test', ''],
        ['//outside.example.test', ''],
      ]) {
        const query = new URLSearchParams({ returnTo: requested, ignored: 'synthetic' });
        const response = await context.request.get(surfacePath('auth', `/${locale}/auth/sign-up?${query}`), {
          maxRedirects: 0,
        });

        expect(response.status()).toBe(302);
        expect(response.headers()['location']).toBe(surfacePath('vault', `/${locale}/passkey/sign-up${expected}`));
      }
    },
  );
}
