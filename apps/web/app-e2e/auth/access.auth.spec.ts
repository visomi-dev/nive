import type { Locator, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  authClientHeaders,
  expect,
  test,
  address,
  signup,
  logout,
  requestRecoveryCode,
  openAccount,
  passwordStart,
  password,
  completeAuthRequest,
  continueAfterSignup,
  passkeyEntry,
  signInDestination,
  verifyPasswordSignup,
  surfacePath,
} from './support/fixtures';
import { completeShortPin } from './support/short-signup';
import { openSignInMethods } from './support/sign-in-providers';

test(
  'registers with a password, protects unverified access and restores SSR sessions',
  { tag: ['@sign-up', '@pwd-auth', '@session'] },
  async ({ page, context }) => {
    const email = address();

    await page.goto(surfacePath('auth', '/en/auth/sign-up/password'));

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await page.getByRole('button', { name: 'Create an account', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible();

    for (const locale of ['en', 'es']) {
      for (const path of ['sign-in', 'sign-up', 'recovery/enroll', 'passkeys/enroll']) {
        const restricted = await context.request.get(
          surfacePath('auth', `/${locale}/auth/${path}?returnTo=%2Fsecurity`),
          { maxRedirects: 2 },
        );
        const html = await restricted.text();

        expect(restricted.url()).toBe(surfacePath('auth', `/${locale}/auth/verify-email?returnTo=%2Fsecurity`));
        expect(restricted.status()).toBe(200);
        expect(html).toContain('<app-email-verify');
      }
    }

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await continueAfterSignup(page);

    const rendered = await context.request.get('/en/home');
    const homeDocument = await rendered.text();

    expect(rendered.status()).toBe(200);
    expect(homeDocument).toMatch(/<app-home\b/);
    expect(homeDocument).not.toContain('Set up spending');
    expect(homeDocument).not.toContain('Left to spend');
    expect(rendered.headers()['cache-control']).toBe('no-store');

    await page.reload();

    await expect(page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();

    await expect(page.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);

    await page.goto('/en/menu');

    for (const width of [360, 1023, 1024, 1440]) {
      await page.setViewportSize({ width, height: 850 });

      const navigation = page.getByRole('navigation', { name: 'Primary navigation', exact: true });

      await expect(navigation).toHaveCount(1);

      for (const name of ['Home', 'Personal', 'Household', 'Menu']) {
        await expect(navigation.getByRole('link', { name, exact: true })).toBeVisible();
      }

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);

      expect(overflow).toBe(false);
    }

    const account = await openAccount(page);

    await account.getByRole('link', { name: 'Email', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('app', '/en/account'));

    const accountNavigation = await openAccount(page);

    await accountNavigation.getByRole('link', { name: 'Security', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('app', '/en/security'));

    await expect(page.getByRole('heading', { name: 'Security', exact: true })).toBeVisible();

    const skip = page.getByRole('link', { name: 'Skip to content', exact: true });

    await expect(skip).toHaveAttribute('href', '/en/security#workspace-main');

    await skip.focus();

    await page.keyboard.press('Enter');

    await expect(page.getByRole('main')).toBeFocused();

    await logout(page);

    const blocked = await context.request.get(surfacePath('app', '/en/security'));

    expect(blocked.url()).toBe(signInDestination('en', '/security'));
  },
);

test(
  'requires a second factor and restarts a lost challenge after reload',
  { tag: ['@pwd-auth', '@otp'] },
  async ({ page }) => {
    const email = await signup(page);

    await logout(page);

    await passwordStart(page, email);

    await page.reload();

    await expect(page.getByText('We couldn’t resume verification.', { exact: false })).toBeVisible();

    await page.getByRole('link', { name: 'Start again', exact: true }).click();

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Confirm your sign-in', exact: true })).toBeVisible();

    const code = await readMailCode(email);

    await expect(page).toHaveURL(/auth\/sign-in\/verify/);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await expect(page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();
  },
);

for (const [label, query, surface, path, name] of [
  ['opens Home after a password sign-in from the site', '', 'vault', '/en/home', 'Welcome back'],
  [
    'returns to the requested page after a password sign-in',
    '?returnTo=%2Fsecurity',
    'app',
    '/en/security',
    'Security',
  ],
] as const) {
  test(label, { tag: ['@pwd-auth', '@session'] }, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    const email = await signup(page);

    await completeShortPin(page, 'en');

    await expect(page.getByRole('heading', { name: 'Your plan', exact: true })).toBeFocused();

    await logout(page);

    await page.goto(surfacePath('auth', `/en/auth/sign-in${query}`));

    await openSignInMethods(page);

    await page.getByRole('link', { name: 'Sign in with a password', exact: true }).click();

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await completeAuthRequest(page, 'password/sign-in', () =>
      page.getByRole('button', { name: 'Sign in', exact: true }).click(),
    );

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await expect(page).toHaveURL(surfacePath(surface, path));

    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  });
}

test(
  'isolates concurrent SSR identities and hydrates each browser with its own session',
  { tag: '@session' },
  async ({ page, context, browser, baseURL }) => {
    const firstEmail = await signup(page);
    const otherContext = await browser.newContext({
      extraHTTPHeaders: authClientHeaders(),
      baseURL,
    });
    const otherPage = await otherContext.newPage();

    try {
      const secondEmail = await signup(otherPage);
      const accountPath = surfacePath('app', '/en/account');

      await Promise.all([page.goto(accountPath), otherPage.goto(accountPath)]);

      await expect(page.locator('app-account')).toBeVisible();

      await expect(otherPage.locator('app-account')).toBeVisible();

      const sessionPath = surfacePath('app', '/api/auth/session');
      const firstSessionResponse = await context.request.get(sessionPath);
      const firstSession = await firstSessionResponse.json();
      const secondSessionResponse = await otherContext.request.get(sessionPath);
      const secondSession = await secondSessionResponse.json();
      const [firstResponse, secondResponse] = await Promise.all([
        context.request.get(accountPath),
        otherContext.request.get(accountPath),
      ]);
      const [firstHtml, secondHtml] = await Promise.all([firstResponse.text(), secondResponse.text()]);

      expect(firstResponse.headers()['cache-control']).toBe('no-store');
      expect(secondResponse.headers()['cache-control']).toBe('no-store');
      expect(firstHtml).toContain(firstEmail);
      expect(firstHtml).not.toContain(secondEmail);
      expect(firstHtml).not.toContain(firstSession.csrfToken);
      expect(secondHtml).toContain(secondEmail);
      expect(secondHtml).not.toContain(firstEmail);
      expect(secondHtml).not.toContain(secondSession.csrfToken);
      expect(firstHtml).toContain('<app-authenticated-layout');
      expect(secondHtml).toContain('<app-authenticated-layout');
      expect(firstHtml).not.toContain('<app-sign-in');
      expect(secondHtml).not.toContain('<app-sign-in');

      await expect(page.locator('app-account p.font-medium')).toHaveText(firstEmail);

      await expect(otherPage.locator('app-account p.font-medium')).toHaveText(secondEmail);

      await expect(page.getByRole('button', { name: 'Change email', exact: true })).toBeEnabled();

      await expect(otherPage.getByRole('button', { name: 'Change email', exact: true })).toBeEnabled();
    } finally {
      await otherContext.close();
    }
  },
);

test('resets a password without signing in', { tag: '@pwd-reset' }, async ({ page, context }) => {
  const email = await signup(page);

  await logout(page);

  await requestRecoveryCode(page, email, 'reset');

  await expect(page.getByRole('heading', { name: 'Choose a new password', exact: true })).toBeVisible();

  const code = await readMailCode(email);
  const replacement = 'Replacement synthetic password 42!';

  await page.getByLabel('Email verification code', { exact: true }).fill(code);

  await page.getByLabel('New password', { exact: true }).fill(replacement);

  await page.getByRole('button', { name: 'Reset password', exact: true }).click();

  await expect(page.getByText('Password reset.', { exact: false })).toBeVisible();

  const refreshed = page.waitForResponse(surfacePath('auth', '/auth/session'));

  await page.evaluate(() => {
    const tab = new BroadcastChannel('visomi-auth');

    tab.postMessage('session-logged-out');
    tab.close();
  });

  const sessionRefresh = await refreshed;

  expect(sessionRefresh.ok()).toBe(true);

  await expect(page.getByText('Password reset. Sign in with your new password.', { exact: true })).toBeVisible();

  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveAttribute(
    'href',
    '/en/auth/sign-in/password',
  );

  const session = await context.request.get('/api/auth/session');
  const result4 = await session.json();

  expect(result4.access).toBe('anonymous');

  await passwordStart(page, email, replacement);

  const factor = await readMailCode(email);

  await page.getByLabel('Verification code', { exact: true }).fill(factor);

  await expect(page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();
});

const publicAuthResumeCases = [
  { label: 'Continue' },
  {
    label: 'Try again',
    prepare: async (page: Page) => {
      await page.route(
        (url) => url.pathname === '/auth/session',
        async (route) => {
          if (new URL(route.request().frame().url()).pathname.startsWith('/handoff/')) {
            await route.continue();

            return;
          }

          const retryClicked = await page.evaluate(() => document.documentElement.hasAttribute('data-session-retry'));

          if (retryClicked) {
            await route.continue();
          } else {
            await route.fulfill({ status: 503 });
          }
        },
      );
    },
    beforeClick: async (resume: Locator) => {
      await resume.evaluate((button) => {
        button.addEventListener('click', () => document.documentElement.setAttribute('data-session-retry', ''), {
          capture: true,
          once: true,
        });
      });
    },
  },
];

const resumeEntry = passkeyEntry ? 'sign-in/other' : 'sign-in';
const resumeTitle = passkeyEntry ? 'Other ways to sign in' : 'Sign-in options';

for (const { label, prepare, beforeClick } of publicAuthResumeCases) {
  test(
    `${label} can resume public auth without a passkey ceremony`,
    { tag: ['@sign-in', '@session'] },
    async ({ page, context }) => {
      let ceremonies = 0;

      context.on('request', (request) => {
        if (new URL(request.url()).pathname.startsWith('/auth/passkeys/authentication/')) {
          ceremonies++;
        }
      });

      await prepare?.(page);

      await page.goto(surfacePath('auth', `/en/auth/${resumeEntry}?returnTo=%2Fwelcome`));

      await expect(page.getByRole('heading', { name: resumeTitle, exact: true })).toBeVisible();

      const account = await context.newPage();

      // Leave the verified source session on public auth for the other tab to transfer.
      await account.route('**/handoff/send?**', (route) =>
        route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Verified</title>' }),
      );

      await verifyPasswordSignup(account);

      await account.waitForURL((url) => url.pathname === '/handoff/send');

      await page.bringToFront();

      await page.evaluate(() => window.dispatchEvent(new Event('focus')));

      const resume = page.getByRole('button', { name: label, exact: true });

      await beforeClick?.(resume);

      const [exchange] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/handoff/exchange'),
        resume.click(),
      ]);

      expect(exchange.status()).toBe(200);

      await expect(page).toHaveURL((url) => url.hostname === 'vault.nive.localhost');

      await continueAfterSignup(page);

      expect(ceremonies).toBe(0);
    },
  );
}
