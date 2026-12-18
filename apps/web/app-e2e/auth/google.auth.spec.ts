import { expect, test } from './support/fixtures';

test(
  'signs in on the public host and exchanges the proof once on the vault host',
  { tag: '@google' },
  async ({ page, context, baseURL }) => {
    const vault = new URL(baseURL!);
    const main = new URL(vault);

    main.hostname = 'nive.localhost';
    const providerOrigins: string[] = [];

    await page.route('https://accounts.google.com/gsi/client', (route) => {
      providerOrigins.push(new URL(route.request().frame().url()).origin);

      return route.fulfill({
        contentType: 'application/javascript',
        body: `window.google = { accounts: { id: {
        initialize(options) { this.options = options; },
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

    await page.goto('/app/en/auth/sign-in');

    const google = page.getByRole('link', { name: 'Sign in with Google', exact: true });

    await expect(google).toBeVisible();

    expect(providerOrigins).toEqual([]);

    await google.click();

    await expect(page).toHaveURL(new URL('/auth/google?lang=en', main).href);

    const exchange = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/auth/google/handoff',
    );

    await page.getByRole('button', { name: 'Synthetic Google account' }).click();

    const response = await exchange;

    expect(response.status()).toBe(200);
    expect(new URL(response.url()).origin).toBe(vault.origin);

    await expect(page).toHaveURL(new URL('/app/en/home', vault).href);

    expect(providerOrigins).toEqual([main.origin]);
    const [publicCookies, vaultCookies] = await Promise.all([
      context.cookies(main.origin),
      context.cookies(vault.origin),
    ]);

    expect(publicCookies.some((cookie) => cookie.name === 'visomi.sid')).toBe(false);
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
