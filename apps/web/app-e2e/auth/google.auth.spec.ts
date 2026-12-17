import type { Page, TestInfo } from '@playwright/test';

import { expect, test, signup } from './support/fixtures';

const area = { tag: '@google' };

const mockGoogle = () => {
  let callback: (result: { credential: string }) => void;
  let initialized = 0;
  let renders = 0;

  Object.defineProperty(window, 'google', {
    value: {
      accounts: {
        id: {
          initialize: (options: { callback: typeof callback }) => {
            callback = options.callback;
            initialized++;
          },
          renderButton: (element: HTMLElement, options: Record<string, string>) => {
            const frame = document.createElement('div');
            const button = document.createElement('button');

            // GIS reserves frame space outside the visible control. Flex shrinking must not narrow it.
            frame.style.display = 'flex';
            frame.style.width = `${Number(options['width']) + 20}px`;
            button.type = 'button';
            button.textContent = 'Synthetic Google account';
            button.style.width = `${options['width']}px`;
            button.style.height = '40px';
            button.style.margin = '0 10px';
            button.setAttribute('data-initialized', String(initialized));
            button.setAttribute('data-renders', String(++renders));
            for (const [key, value] of Object.entries(options)) {
              button.setAttribute(`data-google-${key}`, value);
            }
            button.onclick = () => callback({ credential: 'synthetic-id-token' });
            frame.append(button);
            element.replaceChildren(frame);
          },
          cancel: () => undefined,
        },
      },
    },
  });
};

const installGoogle = () => {
  Object.defineProperty(window, 'google', {
    value: {
      accounts: {
        id: {
          initialize: () => undefined,
          cancel: () => undefined,
          renderButton: (mount: HTMLElement, options: { width: string }) => {
            const button = document.createElement('button');

            button.textContent = 'Synthetic Google button';
            button.style.width = `${options.width}px`;
            button.style.height = '40px';
            mount.replaceChildren(button);
          },
        },
      },
    },
  });
};

test('retries Google reauthentication after another tab invalidates the attempt', area, async ({ page, context }) => {
  await signup(page);

  const sessionResponse = await context.request.get('/api/auth/session');
  const session = await sessionResponse.json();
  const flowId = '33333333-3333-4333-8333-333333333333';
  const expiresAt = '2099-01-01T00:00:00Z';
  const verifications: { flowId: string; code: string }[] = [];
  const retry = page.getByRole('button', { name: 'Try Google again', exact: true });
  let attempts = 0;

  await page.route('**/api/auth/providers', (route) =>
    route.fulfill({
      json: { passkey: true, password: true, totp: true, google: { enabled: true, clientId: 'synthetic-client' } },
    }),
  );

  await page.route('**/api/auth/methods', (route) =>
    route.fulfill({ json: { passkeys: [], password: false, totp: false, google: [{ id: 'synthetic-google' }] } }),
  );

  await page.route('**/api/auth/google/start', (route) => {
    expect(route.request().postDataJSON()).toEqual({ intent: 'reauth' });

    return route.fulfill({
      status: 201,
      json: {
        flowId: '22222222-2222-4222-8222-222222222222',
        expiresAt,
        nonce: 'synthetic-nonce',
        clientId: 'synthetic-client',
      },
    });
  });

  await page.route('**/api/auth/google/complete', async (route) => {
    attempts++;

    if (attempts === 1) {
      await page.evaluate(() => {
        const channel = new BroadcastChannel('visomi-auth');

        channel.postMessage('session-changed');
        channel.close();
      });

      await retry.waitFor({ state: 'visible' });

      await route.abort();

      return;
    }

    await route.fulfill({ status: 202, json: { flowId, expiresAt, factor: 'email' } });
  });

  await page.route('**/api/auth/google/email/verify', (route) => {
    const proof = route.request().postDataJSON() as { flowId: string; code: string };

    verifications.push(proof);

    if (proof.code === '001234') {
      return route.fulfill({ status: 400, json: { error: 'verification_failed' } });
    }

    return route.fulfill({ json: { ...session, method: 'google' } });
  });

  await page.addInitScript(() => {
    let callback: (result: { credential: string }) => void;

    Object.defineProperty(window, 'google', {
      value: {
        accounts: {
          id: {
            initialize: (options: { callback: typeof callback }) => {
              callback = options.callback;
            },
            renderButton: (element: HTMLElement) => {
              const button = document.createElement('button');

              button.type = 'button';
              button.textContent = 'Synthetic Google account';
              button.onclick = () => callback({ credential: 'synthetic-id-token' });
              element.replaceChildren(button);
            },
            cancel: () => undefined,
          },
        },
      },
    });
  });

  await page.goto('/app/en/auth/reauthenticate?returnTo=%2Fsecurity%2Fpassword');

  await page.getByRole('button', { name: 'Synthetic Google account', exact: true }).click();

  await expect(retry).toBeEnabled();

  await retry.click();

  await page.getByRole('button', { name: 'Synthetic Google account', exact: true }).click();

  await expect(
    page.getByText('Enter the code we sent to your email to finish signing in with Google.', { exact: true }),
  ).toBeVisible();

  await expect(page).toHaveURL(/auth\/reauthenticate/);

  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0);

  expect(verifications).toHaveLength(0);

  await page.getByLabel('Verification code', { exact: true }).fill('001234');

  await page.getByRole('button', { name: 'Verify', exact: true }).click();

  await expect(page.getByRole('alert')).toContainText('We couldn’t verify these details.');

  await expect(page).toHaveURL(/auth\/reauthenticate/);

  await page.getByLabel('Verification code', { exact: true }).fill('005678');

  await page.getByRole('button', { name: 'Verify', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Manage password', exact: true })).toBeVisible();

  await expect(page).toHaveURL('/app/en/security/password');

  expect(verifications).toEqual([
    { flowId, code: '001234' },
    { flowId, code: '005678' },
  ]);
});

for (const locale of ['en', 'es']) {
  test.describe(`${locale} page locale`, area, () => {
    test.use({ locale: locale === 'en' ? 'es-MX' : 'en-US' });

    test(`${locale} GIS presentation follows its container and theme without restarting the transaction`, async ({
      page,
    }) => {
      let starts = 0;
      let attempts = 0;
      let release!: () => void;
      const releaseGate = new Promise<void>((resolve) => {
        release = resolve;
      });

      await page.route('**/api/auth/providers', (route) =>
        route.fulfill({
          json: { passkey: true, password: true, totp: false, google: { enabled: true, clientId: 'synthetic-client' } },
        }),
      );

      await page.route('**/api/auth/google/start', (route) => {
        starts++;

        return route.fulfill({
          status: 201,
          json: {
            flowId: '22222222-2222-4222-8222-222222222222',
            expiresAt: '2099-01-01T00:00:00Z',
            nonce: 'synthetic-nonce',
            clientId: 'synthetic-client',
          },
        });
      });

      await page.route('**/api/auth/google/complete', async (route) => {
        attempts++;

        await releaseGate;

        await route.fulfill({ status: 401, json: { error: 'google_token_invalid' } });
      });

      await page.route('https://accounts.google.com/gsi/client?**', (route) => {
        expect(new URL(route.request().url()).searchParams.get('hl')).toBe(locale);

        return route.fulfill({ contentType: 'application/javascript', body: `(${mockGoogle.toString()})();` });
      });

      await page.setViewportSize({ width: 320, height: 844 });

      await page.emulateMedia({ colorScheme: 'light' });

      await page.goto(`/app/${locale}/auth/sign-in`);

      const provider = page.getByRole('button', { name: 'Synthetic Google account', exact: true });
      const providerMount = page.locator('button[data-google-locale]');
      const container = page.locator('app-google-button div[aria-busy]');
      const passkey = page.getByRole('button', {
        name:
          locale === 'en'
            ? 'Use a passkey you set up for Nive'
            : 'Usa una clave de acceso que ya configuraste para Nive',
        exact: true,
      });
      const password = page.getByRole('link', {
        name: locale === 'en' ? 'Sign in with a password' : 'Inicia sesión con una contraseña',
        exact: true,
      });
      const progress = page.getByRole('status').filter({
        hasText: locale === 'en' ? 'Signing in with Google…' : 'Iniciando sesión con Google…',
      });

      await expect(provider).toHaveAttribute('data-google-locale', locale);

      await expect(provider).toHaveAttribute('data-google-shape', 'rectangular');

      await expect(provider).toHaveAttribute('data-google-size', 'large');

      await expect(provider).toHaveAttribute('data-google-text', 'continue_with');

      await expect(provider).toHaveAttribute('data-google-theme', 'outline');

      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 844 });

        await expect
          .poll(async () => {
            const configuredWidth = await provider.getAttribute('data-google-width');
            const configured = Number(configuredWidth);
            const measured = await passkey.evaluate((element) =>
              Math.min(400, Math.floor(element.getBoundingClientRect().width)),
            );
            const visible = await provider.boundingBox();

            return configured === measured && Math.abs((visible?.width ?? 0) - measured) <= 1;
          })
          .toBe(true);

        await expect(provider).toHaveAttribute('data-initialized', '1');
      }

      await page.locator('button[app-theme-switcher]').click();

      await expect(provider).toHaveAttribute('data-google-theme', 'filled_black');

      await expect(container).toHaveCSS('color-scheme', 'light');

      expect(starts).toBe(1);
      const rendered = await provider.getAttribute('data-renders');

      try {
        await provider.click();

        await expect(container).toHaveAttribute('aria-busy', 'true');

        await expect(progress).toBeVisible();

        await expect(providerMount).toBeFocused();

        await expect(providerMount).toBeVisible();

        await expect(passkey).toBeDisabled();

        await expect(page.locator('app-google-button [appUI="loader"]')).toBeVisible();

        await expect(page.locator('app-auth-feedback [appUI="loader"]')).toHaveCount(0);

        await page.setViewportSize({ width: 390, height: 844 });

        await expect(providerMount).toHaveAttribute('data-renders', rendered!);

        // GIS can deliver a duplicate during credential exchange.
        await providerMount.evaluate((element: HTMLButtonElement) => element.click());

        await expect.poll(() => attempts).toBe(1);

        expect(starts).toBe(1);
      } finally {
        release();
      }

      const retry = page.getByRole('button', {
        name: locale === 'en' ? 'Try Google again' : 'Volver a intentar con Google',
      });

      await expect(retry).toBeEnabled();

      await expect(progress).toHaveCount(0);

      await expect(passkey).toBeVisible();

      await expect(password).toBeVisible();

      await expect(container).toHaveAttribute('aria-busy', 'false');

      await retry.click();

      await expect.poll(() => starts).toBe(2);

      await expect(provider).toHaveAttribute('data-initialized', '2');

      await expect(provider).toHaveAttribute('data-google-theme', 'filled_black');
    });
  });
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { promise, release };
}

async function captureGoogle(page: Page, info: TestInfo, filename: string) {
  if (info.project.name === 'auth-chromium') {
    await page.screenshot({ path: info.outputPath(filename), animations: 'disabled' });
  }
}

const enabledGoogle = {
  passkey: true,
  password: true,
  totp: false,
  google: { enabled: true, clientId: 'synthetic-client' },
};
const googleFlow = {
  flowId: '22222222-2222-4222-8222-222222222222',
  expiresAt: '2099-01-01T00:00:00Z',
  nonce: 'synthetic-nonce',
  clientId: 'synthetic-client',
};

for (const surface of [
  { path: 'sign-in', locale: 'en', viewport: { width: 1280, height: 900 }, colorScheme: 'light' },
  { path: 'sign-up', locale: 'es', viewport: { width: 390, height: 844 }, colorScheme: 'dark' },
] as const) {
  test(
    `reserves the Google button slot through provider lookup and script load on ${surface.path}`,
    area,
    async ({ page }, info) => {
      const providers = gate();
      const script = gate();
      let starts = 0;

      await page.route('**/api/auth/providers', async (route) => {
        await providers.promise;

        await route.fulfill({ json: enabledGoogle });
      });

      await page.route('**/api/auth/google/start', async (route) => {
        starts++;

        expect(route.request().postDataJSON()).toEqual({ intent: 'login' });

        await route.fulfill({ status: 201, json: googleFlow });
      });

      await page.route('https://accounts.google.com/gsi/client?**', async (route) => {
        await script.promise;

        await route.fulfill({ contentType: 'application/javascript', body: `(${installGoogle.toString()})();` });
      });

      await page.setViewportSize(surface.viewport);

      await page.emulateMedia({ colorScheme: surface.colorScheme, reducedMotion: 'reduce' });

      const google = page.locator('app-google-button');
      const skeleton = google.locator('[data-google-skeleton]');
      const button = google.getByRole('button', { name: 'Synthetic Google button' });
      const nextLink = page.locator(`app-${surface.path} a[href$="/${surface.path}/password"]`);
      const main = page.getByRole('main');
      const heading = main.getByRole('heading', { level: 1 });

      try {
        await page.goto(`/app/${surface.locale}/auth/${surface.path}`, { waitUntil: 'domcontentloaded' });

        await expect(skeleton).toBeVisible();

        await expect(skeleton).toHaveAttribute('aria-hidden', 'true');

        await expect(skeleton).toHaveCSS('animation-name', 'none');

        await expect(google.getByRole('button')).toHaveCount(0);

        await page.evaluate(() => document.fonts.ready);

        const initial = await Promise.all([skeleton.boundingBox(), heading.boundingBox(), nextLink.boundingBox()]);
        const scriptRequest = page.waitForRequest('https://accounts.google.com/gsi/client?**');

        expect(initial[0]?.width).toBeGreaterThan(0);
        expect(initial[0]?.height).toBe(40);
        expect(initial[1]).not.toBeNull();
        expect(initial[2]).not.toBeNull();
        expect(starts).toBe(0);
        providers.release();

        await scriptRequest;

        await expect(skeleton).toBeVisible();

        const during = await Promise.all([skeleton.boundingBox(), heading.boundingBox(), nextLink.boundingBox()]);

        expect(during).toEqual(initial);

        await captureGoogle(page, info, `google-loading-${surface.path}.png`);

        script.release();

        await expect(button).toBeVisible();

        await expect(skeleton).toHaveCount(0);

        const rendered = await button.boundingBox();

        expect(rendered?.height).toBe(initial[0]?.height);
        expect(rendered?.x).toBe(initial[0]?.x);
        expect(rendered?.y).toBe(initial[0]?.y);
        expect(Math.abs(rendered!.width - initial[0]!.width)).toBeLessThanOrEqual(1);
        const settled = await Promise.all([heading.boundingBox(), nextLink.boundingBox()]);

        expect(settled).toEqual(initial.slice(1));
        expect(starts).toBe(1);

        await captureGoogle(page, info, `google-ready-${surface.path}.png`);
      } finally {
        providers.release();
        script.release();
      }
    },
  );
}

for (const [state, response] of [
  ['disabled', { json: { ...enabledGoogle, google: { enabled: false, clientId: null } } }],
  ['unavailable', { status: 503, json: { error: 'synthetic_unavailable' } }],
] as const) {
  test(`removes the placeholder after ${state} provider discovery`, area, async ({ page }) => {
    const initial = gate();
    let starts = 0;

    await page.route('**/api/auth/providers', async (route) => {
      await initial.promise;

      await route.fulfill(response);
    });

    await page.route('**/api/auth/google/start', (route) => {
      starts++;

      return route.abort();
    });

    try {
      await page.goto('/app/en/auth/sign-up', { waitUntil: 'domcontentloaded' });

      await expect(page.locator('[data-google-skeleton]')).toBeVisible();

      initial.release();

      await expect(page.locator('app-google-button')).toHaveCount(0);

      await expect(page.getByRole('link', { name: 'Create an account with a password', exact: true })).toBeVisible();

      expect(starts).toBe(0);
    } finally {
      initial.release();
    }
  });
}

test('removes the placeholder after a blocked Google script and keeps the retry action', area, async ({ page }) => {
  await page.route('**/api/auth/providers', (route) => route.fulfill({ json: enabledGoogle }));

  await page.route('**/api/auth/google/start', (route) => route.fulfill({ status: 201, json: googleFlow }));

  await page.route('https://accounts.google.com/gsi/client?**', (route) => route.abort());

  await page.goto('/app/en/auth/sign-up');

  await expect(page.getByRole('button', { name: 'Try Google again', exact: true })).toBeEnabled();

  await expect(page.getByRole('alert')).toContainText('We couldn’t complete this action.');

  await expect(page.locator('[data-google-skeleton]')).toHaveCount(0);

  await expect(page.getByRole('link', { name: 'Create an account with a password', exact: true })).toBeVisible();
});
