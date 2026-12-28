import { expect, test, surfacePath } from './support/fixtures';

const signIn = '/en/auth/sign-in/other';

test(
  'signs in on the public host and exchanges the proof once on the vault host',
  { tag: '@google' },
  async ({ page, context, baseURL }) => {
    const vault = new URL(baseURL!);
    const main = new URL(vault);

    main.hostname = 'auth.nive.localhost';
    const providerOrigins: string[] = [];

    await page.route(/^https:\/\/accounts\.google\.com\/gsi\/client(?:\?|$)/, (route) => {
      providerOrigins.push(new URL(route.request().frame().url()).origin);

      return route.fulfill({
        contentType: 'application/javascript',
        body: `window.google = { accounts: { id: {
        initialize(options) { this.options = options; },
        cancel() {},
        renderButton(node) {
          const button = document.createElement('button');
          button.textContent = 'Synthetic Google account';
          button.onclick = () => this.options.callback({
            credential: ['synthetic', this.options.nonce, crypto.randomUUID()].join('.')
          });
          node.append(button);
        }
      } } };`,
      });
    });

    await page.goto(surfacePath('auth', signIn));

    await expect(page).toHaveURL(new URL(signIn, main).href);

    await expect(page.getByRole('button', { name: 'Synthetic Google account' })).toBeVisible();

    const exchange = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/auth/handoff/exchange',
    );

    const handoff = page.waitForRequest((request) => new URL(request.url()).pathname === '/handoff/send');

    await page.getByRole('button', { name: 'Synthetic Google account' }).click();

    const sent = await handoff;

    expect(new URL(sent.url()).searchParams.get('returnTo')).toBe('/en/home');

    const response = await exchange;

    expect(response.status()).toBe(200);
    expect(new URL(response.url()).origin).toBe(vault.origin);

    // Home sends an account without a vault to Welcome.
    await expect(page).toHaveURL(new URL('/en/welcome', vault).href);

    expect(providerOrigins).toEqual([main.origin]);
    const [publicCookies, vaultCookies] = await Promise.all([
      context.cookies(main.origin),
      context.cookies(vault.origin),
    ]);

    expect(publicCookies.map(({ name }) => name)).toContain('visomi.auth');
    expect(publicCookies.some((cookie) => cookie.name === 'visomi.sid')).toBe(false);
    expect(vaultCookies.some((cookie) => cookie.name === 'visomi.auth')).toBe(false);
    expect(vaultCookies.some((cookie) => cookie.name === 'visomi.sid')).toBe(true);

    const proof = response.request().postDataJSON();

    await context.clearCookies({ name: 'visomi.sid' });

    const session = await context.request.get(new URL('/api/auth/session', vault).href);
    const { csrfToken } = await session.json();
    const replay = await context.request.post(response.url(), {
      headers: { origin: vault.origin, 'x-csrf-token': csrfToken },
      data: proof,
    });
    const wrongOrigin = await context.request.post(response.url(), {
      headers: { origin: main.origin, 'x-csrf-token': csrfToken },
      data: proof,
    });

    expect(replay.status()).toBe(401);
    expect(wrongOrigin.status()).toBe(403);
  },
);

test('keeps the sign-up links in place while Google draws its button', { tag: '@google' }, async ({ page }) => {
  let draw!: () => void;
  const measured = new Promise<void>((resolve) => {
    draw = resolve;
  });

  await page.route(/^https:\/\/accounts\.google\.com\/gsi\/client(?:\?|$)/, async (route) => {
    await measured;

    // Google fills its button some time after renderButton returns, so it stays empty here.
    await route.fulfill({
      contentType: 'application/javascript',
      body: 'window.google = { accounts: { id: { initialize() {}, renderButton() {}, cancel() {} } } };',
    });
  });

  const script = page.waitForRequest(/^https:\/\/accounts\.google\.com\/gsi\/client/);

  await page.goto(surfacePath('auth', '/en/auth/sign-up'));

  await expect(page).toHaveURL(surfacePath('vault', '/en/passkey/sign-up'));

  await page.getByRole('link', { name: 'Google or password', exact: true }).click();

  await expect(page).toHaveURL(surfacePath('auth', '/en/auth/sign-up/other'));

  await script;

  const password = page.getByRole('link', { name: 'Use a password', exact: true });
  const before = await password.boundingBox();

  draw();

  await expect(page.locator('[data-google-skeleton]')).toHaveCount(0);

  const after = await password.boundingBox();

  expect(after).toEqual(before);

  await password.click();

  await expect(page).toHaveURL(surfacePath('auth', '/en/auth/sign-up/password'));
});

for (const action of ['sign-in', 'sign-up'] as const) {
  for (const enabled of [false, true]) {
    test(
      `keeps one ${action} row when Google is ${enabled ? 'enabled' : 'disabled'}`,
      { tag: '@google' },
      async ({ page }) => {
        let release!: () => void;
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        const providers = surfacePath('vault', '/api/auth/providers');
        const returned = page.waitForResponse(providers);
        const requests: string[] = [];

        page.on('request', (request) => {
          if (new URL(request.url()).hostname === 'accounts.google.com') {
            requests.push(request.url());
          }
        });

        await page.route(providers, async (route) => {
          await pending;

          if (enabled) {
            await route.continue();
          } else {
            await route.fulfill({ json: { passkey: true, password: true, totp: true, google: { enabled: false } } });
          }
        });

        await page.setViewportSize({ width: 320, height: 568 });

        const query = '?returnTo=%2Fvault%2Fwords';

        await page.goto(surfacePath('auth', `/en/auth/${action}${query}`));

        await expect(page).toHaveURL(surfacePath('vault', `/en/passkey/${action}${query}`));

        const choice = page.getByRole('link', { name: /^(Use a password|Google or password)$/ });
        const accountLink = page.getByRole('link', {
          name: action === 'sign-up' ? 'Sign in' : 'Create an account',
          exact: true,
        });

        await expect(choice).toHaveText('Use a password');

        await expect(choice).toHaveAttribute('href', surfacePath('auth', `/en/auth/${action}/password${query}`));

        await page.evaluate(() => document.fonts.ready);

        const before = await choice.boundingBox();
        const accountBefore = await accountLink.boundingBox();

        release();

        await returned;

        await expect(choice).toHaveText(enabled ? 'Google or password' : 'Use a password');

        await expect(choice).toHaveAttribute(
          'href',
          surfacePath('auth', `/en/auth/${action}/${enabled ? 'other' : 'password'}${query}`),
        );

        const after = await choice.boundingBox();
        const accountAfter = await accountLink.boundingBox();

        expect(after).toEqual(before);
        expect(accountAfter).toEqual(accountBefore);
        expect(requests).toEqual([]);
      },
    );
  }
}

test('keeps sign-up controls fully visible at 320 × 568', { tag: '@sign-up' }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });

  const query = '?returnTo=%2Fvault%2Fwords';

  await page.goto(surfacePath('auth', `/en/auth/sign-up${query}`));

  await expect(page.getByLabel('Email address', { exact: true })).toBeInViewport({ ratio: 1 });

  await expect(page.getByRole('button', { name: 'Create my account' })).toBeInViewport({ ratio: 1 });

  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute(
    'href',
    surfacePath('vault', `/en/passkey/sign-in${query}`),
  );
});
