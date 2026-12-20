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

    await expect(accountNav.getByRole('link', { name: 'Open your vault', exact: true })).toHaveAttribute(
      'href',
      surfacePath('vault', '/en/home'),
    );

    await accountNav.getByRole('button', { name: 'Sign out', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('auth', '/en/auth/sign-in'));

    const signedOut = await sessions();

    expect(signedOut.map(({ authenticated }) => authenticated)).toEqual([false, false, false]);
  },
);
