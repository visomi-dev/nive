import { randomUUID } from 'node:crypto';

import type { Locator, Page } from '@playwright/test';
import { authenticator, readMailCode } from '@visomi-stack/dev-testing';

import { redirectGoogle } from './support/google-browser';
import { sessionHeaders } from './support/combined-passkey';
import { expect, password as syntheticPassword, test, surfacePath, verifyPasswordSignup } from './support/fixtures';

test('signs in on the shared origin with one session and no handoff', { tag: '@google' }, async ({ page, context }) => {
  await redirectGoogle(page, randomUUID());

  const handoffs: string[] = [];

  page.on('request', (request) => {
    if (new URL(request.url()).pathname.includes('/handoff/')) {
      handoffs.push(request.method());
    }
  });

  await googleEntry(page, 'en', '/home');

  await expect(page).toHaveURL(surfacePath('vault', '/app/en/welcome'));

  const cookies = await context.cookies(new URL(page.url()).origin);

  expect(cookies.filter(({ name }) => /^visomi\.(?:sid|auth|app)$/.test(name)).map(({ name }) => name)).toEqual([
    'visomi.sid',
  ]);
  expect(handoffs).toEqual([]);
});

for (const enabled of [false, true]) {
  test(
    `shows sign-in choices when Google is ${enabled ? 'enabled' : 'disabled'}`,
    { tag: '@google' },
    async ({ page }) => {
      const providers = surfacePath('vault', '/api/auth/providers');
      const returned = page.waitForResponse(providers);

      await page.route(providers, (route) =>
        enabled
          ? route.continue()
          : route.fulfill({ json: { passkey: true, password: true, totp: true, google: { enabled: false } } }),
      );

      const query = '?returnTo=%2Fvault%2Fwords';

      await page.goto(surfacePath('vault', `/app/en/passkey/sign-in${query}`));

      await returned;

      await expect(page.getByRole('link', { name: 'Use a password', exact: true })).toHaveJSProperty(
        'href',
        surfacePath('auth', `/app/en/auth/sign-in/password${query}`),
      );

      await expect(page.getByRole('button', { name: 'Continue with Google' })).toHaveCount(enabled ? 1 : 0);
    },
  );

  test(
    `shows the sign-up choices when Google is ${enabled ? 'enabled' : 'disabled'}`,
    { tag: '@google' },
    async ({ page }) => {
      const providers = surfacePath('vault', '/api/auth/providers');
      const returned = page.waitForResponse(providers);
      const providerRequests: string[] = [];

      page.on('request', (request) => {
        if (new URL(request.url()).hostname === 'accounts.google.com') {
          providerRequests.push(new URL(request.url()).pathname);
        }
      });

      await page.route(providers, (route) => {
        if (enabled) {
          return route.continue();
        }

        return route.fulfill({ json: { passkey: true, password: true, totp: true, google: { enabled: false } } });
      });

      await page.setViewportSize({ width: 320, height: 568 });

      const query = '?returnTo=%2Fvault%2Fwords';

      await page.goto(surfacePath('auth', `/app/en/auth/sign-up${query}`));

      await returned;

      const google = page.getByRole('button', { name: 'Continue with Google' });
      const password = page.getByRole('link', { name: 'Use a password', exact: true });

      await expect(password).toHaveJSProperty('href', surfacePath('auth', `/app/en/auth/sign-up/password${query}`));

      await expect(page.getByText('Already have an account?')).toHaveCSS('text-align', 'center');

      await expect(page.getByRole('button', { name: 'Create my account' })).toBeInViewport({ ratio: 1 });

      await expect(google).toHaveCount(enabled ? 1 : 0);

      expect(providerRequests).toEqual([]);
    },
  );
}

test('matches the primary and Google controls on mobile and desktop', { tag: '@google' }, async ({ page }) => {
  for (const [route, primaryLabel] of [
    ['sign-in', 'Sign in'],
    ['sign-up', 'Create my account'],
  ] as const) {
    await page.goto(surfacePath('vault', `/app/en/passkey/${route}`));

    const primary = page.getByRole('button', { name: primaryLabel, exact: true });
    const google = page.getByRole('button', { name: 'Continue with Google', exact: true });

    await expect(primary).toBeVisible();

    await expect(google).toBeVisible();

    await page.evaluate(() => document.fonts.ready);

    for (const width of [390, 1366]) {
      await page.setViewportSize({ width, height: 900 });

      const [primaryEdges, googleEdges] = await Promise.all([buttonEdges(primary), buttonEdges(google)]);

      expect(googleEdges).toEqual(primaryEdges);
    }
  }
});

async function buttonEdges(button: Locator) {
  const box = await button.boundingBox();

  if (!box) {
    throw new Error('Authentication button has no layout box');
  }

  return { left: box.x, right: box.x + box.width, height: box.height };
}

test('keeps sign-up controls fully visible at 320 × 568', { tag: '@sign-up' }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });

  const query = '?returnTo=%2Fvault%2Fwords';

  await page.goto(surfacePath('auth', `/app/en/auth/sign-up${query}`));

  await expect(page.getByLabel('Email address', { exact: true })).toBeInViewport({ ratio: 1 });

  await expect(page.getByRole('button', { name: 'Create my account' })).toBeInViewport({ ratio: 1 });

  await expect(page.getByRole('link', { name: 'Sign in', exact: true })).toHaveJSProperty(
    'href',
    surfacePath('vault', `/app/en/passkey/sign-in${query}`),
  );
});

async function googleEntry(page: Page, locale: 'es' | 'en', returnTo = '/account') {
  await page.goto(
    surfacePath('auth', `/${locale}/passkey/sign-in?${new URLSearchParams({ returnTo, signedOut: '1' })}`),
  );

  await page.getByRole('button', { name: locale === 'es' ? 'Continuar con Google' : 'Continue with Google' }).click();

  await page.getByRole('link', { name: 'Choose account' }).click();
}

async function redirectEntry(page: Page, locale: 'en' | 'es', returnTo?: string) {
  const query = returnTo ? `?${new URLSearchParams({ returnTo })}` : '';

  await page.goto(surfacePath('vault', `/${locale}/passkey/sign-up${query}`));

  await page.getByRole('button', { name: locale === 'es' ? 'Continuar con Google' : 'Continue with Google' }).click();

  await expect(page.getByRole('link', { name: 'Choose account' })).toBeVisible();
}

test(
  'confirms a first Google sign-in with the existing password and email code',
  { tag: '@google' },
  async ({ page }) => {
    const subject = randomUUID();
    const email = `${subject}@gmail.com`;
    const heading = page.getByRole('heading', { name: 'Ya tienes cuenta en Nive' });

    await verifyPasswordSignup(page, email);

    await expect(page).toHaveURL(surfacePath('vault', '/app/en/welcome'));

    await page.context().clearCookies();

    await redirectGoogle(page, subject);

    await redirectEntry(page, 'es', '/account');

    await page.getByRole('link', { name: 'Choose account' }).click();

    await expect(heading).toBeVisible();

    await expect(heading).toBeFocused();

    await expect(page.getByText(email, { exact: false })).toHaveCount(0);

    await page.getByLabel('Contraseña', { exact: true }).fill(syntheticPassword);

    await page.getByRole('button', { name: 'Verificar contraseña' }).press('Enter');

    const code = page.getByLabel('Código de verificación', { exact: true });

    await expect(code).toBeVisible();

    const emailCode = await readMailCode(email);

    await code.fill(emailCode);

    await expect(page).toHaveURL(surfacePath('app', '/app/es/account'));

    await page.context().clearCookies();

    await redirectEntry(page, 'es', '/account');

    await page.getByRole('link', { name: 'Choose account' }).click();

    await expect(page).toHaveURL(surfacePath('app', '/app/es/account'));

    await expect(heading).toHaveCount(0);
  },
);

test('confirms a first Google sign-in by passkey through Angular navigation', { tag: '@google' }, async ({ page }) => {
  const subject = randomUUID();
  const email = `${subject}@gmail.com`;
  const origin = new URL(surfacePath('vault', '/')).origin;
  const device = authenticator();
  const registrationHeaders = await sessionHeaders(page, origin);
  const registration = await page.request.post(`${origin}/api/auth/passkeys/combined/registration/options`, {
    headers: registrationHeaders,
    data: { email },
  });

  expect(registration.ok()).toBe(true);
  const { options, challengeId } = await registration.json();
  const credentialHeaders = await sessionHeaders(page, origin);
  const registered = await page.request.post(`${origin}/api/auth/passkeys/combined/registration/verify`, {
    headers: credentialHeaders,
    data: { challengeId, response: device.register(options.challenge, origin, options.rp.id) },
  });

  expect(registered.status()).toBe(201);
  const { flowId, user } = await registered.json();
  const verificationHeaders = await sessionHeaders(page, origin);
  const emailCode = await readMailCode(email);
  const verified = await page.request.post(`${origin}/api/auth/email/verify`, {
    headers: verificationHeaders,
    data: { flowId, code: emailCode },
  });

  expect(verified.ok()).toBe(true);

  await page.context().clearCookies();

  let dismiss = true;

  await page.exposeFunction('googleConfirmationAssertion', (challenge: string, rpId: string) => {
    if (dismiss) {
      dismiss = false;

      return null;
    }

    return device.authenticate(challenge, origin, rpId, { userId: user.id });
  });

  await page.addInitScript(() => {
    // WebKit exposes no credentials container on the local HTTP origin.
    const nativeCredentials = navigator.credentials as CredentialsContainer | undefined;
    const view = window as Window & {
      googleConfirmationAssertion?: (
        challenge: string,
        rpId: string,
      ) => Promise<{ id: string; rawId: string; type: string; response: Record<string, string> } | null>;
    };
    // eslint-disable-next-line unicorn/consistent-function-scoping -- The browser init script is serialized.
    const decode = (value: string) =>
      Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

    const get = async (request?: CredentialRequestOptions) => {
      if (!location.pathname.endsWith('/vault/google-confirm')) {
        return nativeCredentials ? CredentialsContainer.prototype.get.call(nativeCredentials, request) : null;
      }

      const publicKey = request?.publicKey;

      if (publicKey?.userVerification !== 'required' || publicKey.extensions) {
        throw new Error('unexpected_google_confirmation_options');
      }

      const challenge = btoa(String.fromCharCode(...new Uint8Array(publicKey.challenge as ArrayBuffer)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', '');
      const signed = await view.googleConfirmationAssertion!(challenge, publicKey.rpId!);

      if (!signed) {
        throw new DOMException('Synthetic dismissal', 'NotAllowedError');
      }

      return {
        ...signed,
        rawId: decode(signed.rawId),
        response: Object.fromEntries(Object.entries(signed.response).map(([key, value]) => [key, decode(value)])),
        getClientExtensionResults: () => ({}),
      };
    };

    if (nativeCredentials) {
      Object.defineProperty(nativeCredentials, 'get', { value: get });
    } else {
      Object.defineProperty(navigator, 'credentials', { value: { get } });
    }
  });

  await redirectGoogle(page, subject);

  await googleEntry(page, 'es');

  const passkey = page.getByRole('button', { name: 'Usar huella o rostro' });

  await expect(passkey).toBeEnabled();

  await expect(page.getByRole('button', { name: 'Usar contraseña' })).toHaveCount(0);

  await page.evaluate(() => document.documentElement.setAttribute('data-google-confirmation-test', 'active'));

  await passkey.press('Enter');

  await expect(page).toHaveURL(surfacePath('vault', '/app/es/vault/google-confirm'));

  await expect.poll(() => dismiss).toBe(false);

  await expect(passkey).toBeEnabled();

  await passkey.press('Enter');

  await expect(page).toHaveURL(surfacePath('app', '/app/es/account'));

  await expect(page.locator('html')).toHaveAttribute('data-google-confirmation-test', 'active');

  await page.context().clearCookies();

  await googleEntry(page, 'es');

  await expect(page).toHaveURL(surfacePath('app', '/app/es/account'));

  await expect(passkey).toHaveCount(0);
});

test(
  'creates an account through the API callback and refuses a replay',
  { tag: '@google' },
  async ({ page, context }) => {
    await redirectGoogle(page, randomUUID());

    await redirectEntry(page, 'en');

    const choose = page.getByRole('link', { name: 'Choose account' });
    const callback = await choose.getAttribute('href');
    const returned = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/auth/google/callback',
    );

    await choose.click();

    const response = await returned;

    expect(response.status()).toBe(303);
    expect(response.headers()).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    expect(response.headers()['location']).toBe('/app/en/home');

    await expect(page).toHaveURL(surfacePath('vault', '/app/en/welcome'));

    const replay = await context.request.get(callback!, { maxRedirects: 0 });

    expect(replay.status()).toBe(303);
    expect(replay.headers()['location']).toBe('/app/en/passkey/sign-in?google=failed');
  },
);

test('returns to the localized sign-up page when Google is cancelled', { tag: '@google' }, async ({ page }) => {
  await redirectGoogle(page, randomUUID());

  await redirectEntry(page, 'es', '/account');

  await page.getByRole('link', { name: 'Cancel', exact: true }).click();

  await expect(page).toHaveURL(surfacePath('vault', '/app/es/passkey/sign-up?google=failed&returnTo=%2Faccount'));

  await expect(page.getByRole('status').filter({ hasText: 'No pudimos continuar con Google.' })).toBeVisible();
});

test('rejects a mismatched Google state', { tag: '@google' }, async ({ page }) => {
  await redirectGoogle(page, randomUUID());

  await redirectEntry(page, 'es');

  await page.getByRole('link', { name: 'Wrong state', exact: true }).click();

  await expect(page).toHaveURL(surfacePath('vault', '/app/en/passkey/sign-in?google=failed'));

  await expect(page.getByRole('status').filter({ hasText: 'We couldn’t continue with Google.' })).toBeVisible();
});

test(
  'offers the methods the existing account has and ends an expired confirmation',
  { tag: '@google' },
  async ({ page }) => {
    const endpoint = '**/api/auth/google/pending';

    await redirectGoogle(page, randomUUID());

    let methods = { passkey: true, password: true };
    let expiresAt = new Date(Date.now() + 120_000).toISOString();

    await page.route('**/api/auth/google/callback?**', (route) =>
      // WebKit cannot fulfill a route with a redirect status.
      route.fulfill({
        contentType: 'text/html',
        body: `<script>location.replace('/app/es/auth/google/confirm?returnTo=%2Faccount')</script>`,
      }),
    );

    await page.route(endpoint, (route) =>
      route.fulfill({ json: { pending: { factor: 'account', flowId: randomUUID(), methods, expiresAt } } }),
    );

    await page.route('**/auth/google/account/password/start', (route) =>
      route.fulfill({
        status: 202,
        json: { factor: 'totp', flowId: randomUUID(), expiresAt },
      }),
    );

    await googleEntry(page, 'es');

    const usePassword = page.getByRole('button', { name: 'Usar contraseña' });

    await expect(usePassword).toBeEnabled();

    await usePassword.press('Enter');

    const confirm = page.getByRole('button', { name: 'Verificar contraseña' });

    await expect(confirm).toBeEnabled();

    await page.getByLabel('Contraseña', { exact: true }).fill(syntheticPassword);

    await confirm.press('Enter');

    const backup = page.getByRole('button', { name: /respaldo/i });

    await expect(backup).toBeVisible();

    await backup.press('Enter');

    await expect(page.getByRole('button', { name: 'Usar la app autenticadora' })).toBeVisible();

    methods = { passkey: false, password: false };

    await googleEntry(page, 'es');

    await expect(page.getByRole('button', { name: 'Recuperar mi cuenta' })).toBeEnabled();

    expiresAt = new Date(Date.now() - 1000).toISOString();

    await googleEntry(page, 'es');

    await expect(page.getByRole('status').filter({ hasText: 'Esta confirmación venció' })).toBeVisible();

    await page.goto(surfacePath('vault', '/app/es/vault/google-confirm'));

    await expect(page.getByRole('status').filter({ hasText: 'Esta confirmación venció' })).toBeVisible();
  },
);
