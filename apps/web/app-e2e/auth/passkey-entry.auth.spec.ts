import { expect, logout, signInDestination, surfacePath, test } from './support/fixtures';
import { saveShortPlan, shortSignup } from './support/short-signup';

test('opens the configured sign-in screen from the public site', { tag: '@sign-in' }, async ({ page }) => {
  await page.goto(surfacePath('site', '/es/'));

  const entry = page.getByRole('link', { name: 'Entrar', exact: true }).first();

  await entry.click();

  await expect(page).toHaveURL(signInDestination('es'));

  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test.describe('one passkey entry', { tag: ['@sign-in', '@session'] }, () => {
  test('keeps the primary action visible at 320px and preserves a safe return through other methods', async ({
    page,
  }) => {
    const googleRequests: string[] = [];

    page.on('request', (request) => {
      if (request.url().startsWith('https://accounts.google.com/')) {
        googleRequests.push(new URL(request.url()).hostname);
      }
    });

    await page.setViewportSize({ width: 320, height: 568 });

    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });

    await page.goto(surfacePath('auth', '/es/auth/sign-in?returnTo=%2Fvault%2Fwords'));

    await expect(page).toHaveURL(signInDestination('es', '/vault/words'));

    await expect(page.getByRole('heading', { name: 'Entra a Nive' })).toBeVisible();

    const enter = page.getByRole('button', { name: 'Entrar', exact: true });
    const other = page.getByRole('link', { name: 'Google o contraseña' });
    const recovery = page.getByRole('link', { name: 'No puedo entrar a mi cuenta' });
    const signup = page.getByRole('link', { name: 'Crear una cuenta' });

    await expect(enter).toBeEnabled();

    const button = await enter.boundingBox();

    expect(button?.height).toBeGreaterThanOrEqual(48);
    expect(button!.y + button!.height).toBeLessThanOrEqual(568);
    const sizing = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));

    expect(sizing.scroll).toBeLessThanOrEqual(sizing.client);
    expect(googleRequests).toEqual([]);

    for (const target of [other, recovery, signup]) {
      const box = await target.boundingBox();

      expect(box?.height).toBeGreaterThanOrEqual(44);
    }

    await enter.focus();

    await page.keyboard.press('Tab');

    await expect(other).toBeFocused();

    await expect(other).toHaveCSS('outline-style', 'solid');

    await page.keyboard.press('Tab');

    await expect(recovery).toBeFocused();

    await page.keyboard.press('Tab');

    await expect(signup).toBeFocused();

    await other.click();

    await expect(page).toHaveURL(surfacePath('auth', '/es/auth/sign-in/other?returnTo=%2Fvault%2Fwords'));

    await expect(page.getByRole('heading', { name: 'Otras formas de entrar' })).toBeVisible();

    await expect(page.getByRole('button', { name: /llave de acceso/ })).toHaveCount(0);

    await expect(page.getByRole('link', { name: 'Usar huella, rostro o PIN' })).toHaveAttribute(
      'href',
      signInDestination('es', '/vault/words'),
    );

    await page.getByRole('link', { name: 'Entrar con contraseña' }).click();

    await expect(page).toHaveURL(surfacePath('auth', '/es/auth/sign-in/password?returnTo=%2Fvault%2Fwords'));

    await page.setViewportSize({ width: 640, height: 400 });

    const zoomSizing = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      client: document.documentElement.clientWidth,
    }));

    expect(zoomSizing.scroll).toBeLessThanOrEqual(zoomSizing.client);

    await page.goBack();

    await page.goto(surfacePath('auth', '/es/auth/sign-in?returnTo=https%3A%2F%2Foutside.test'));

    await expect(page).toHaveURL(signInDestination('es'));
  });

  test('dismisses the automatic attempt quietly and only retries on tap', async ({ page }) => {
    let calls = 0;

    await page.exposeFunction('recordPasskeyAttempt', () => calls++);

    await page.addInitScript(() => {
      localStorage.setItem('nive:g1:nive:passkey-used', 'true');
      const view = window as unknown as Window & { recordPasskeyAttempt: () => Promise<void> };

      const get = async () => {
        await view.recordPasskeyAttempt();

        throw new DOMException('Dismissed', 'NotAllowedError');
      };

      Object.defineProperty(navigator, 'credentials', { value: { get } });
    });

    await page.goto(signInDestination('en', undefined, true));

    const enter = page.getByRole('button', { name: 'Sign in', exact: true });

    await expect(enter).toBeEnabled();

    await expect(page).toHaveURL(signInDestination());

    expect(calls).toBe(0);

    await page.reload();

    await expect.poll(() => calls).toBe(1);

    await expect(enter).toBeEnabled();

    await expect(page.getByRole('alert')).toHaveCount(0);

    await page.evaluate(() => {
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await enter.click();

    await expect(page.getByRole('alert')).toBeVisible();

    expect(calls).toBe(2);
  });

  test('remembers a successful passkey and enters Home in the same document after signing out', async ({
    page,
    browserName,
  }) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');

    const journey = await shortSignup(page, 'passkey', 'en', false);

    await saveShortPlan(page, journey);

    const requests: string[] = [];

    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/auth/passkeys/combined/authentication/options') {
        requests.push(request.method());
      }
    });

    await logout(page);

    const button = page.getByRole('button', { name: 'Sign in', exact: true });

    await expect(button).toBeEnabled();

    const known = await page.evaluate(() => localStorage.getItem('nive:g1:nive:passkey-used'));

    expect(known).toBe('true');
    expect(requests).toEqual([]);

    await page.evaluate(() => {
      Object.defineProperty(window, 'entryDocument', { value: true });
    });

    await button.click();

    await expect(page).toHaveURL(surfacePath('vault', '/en/home'));

    await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

    const sameDocument = await page.evaluate(() => 'entryDocument' in window);

    expect(sameDocument).toBe(true);
    expect(requests).toEqual(['POST']);
  });

  test('keeps one request active and aborts it when leaving the entry', async ({ page }) => {
    let calls = 0;
    let canceled = false;

    await page.exposeFunction('recordPasskeyAttempt', () => calls++);

    await page.exposeFunction('recordPasskeyCancel', () => (canceled = true));

    await page.addInitScript(() => {
      localStorage.setItem('nive:g1:nive:passkey-used', 'true');
      const view = window as unknown as Window & {
        recordPasskeyAttempt: () => Promise<void>;
        recordPasskeyCancel: () => Promise<void>;
      };

      const get: CredentialsContainer['get'] = (options) => {
        void view.recordPasskeyAttempt();

        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => {
              void view.recordPasskeyCancel();
              reject(options.signal?.reason);
            },
            { once: true },
          );
        });
      };

      Object.defineProperty(navigator, 'credentials', { value: { get } });
    });

    await page.goto(signInDestination());

    const enter = page.getByRole('button', { name: 'Sign in', exact: true });

    await expect.poll(() => calls).toBe(1);

    await expect(enter).toHaveAttribute('aria-busy', 'true');

    await enter.evaluate((button: HTMLButtonElement) => button.click());

    await expect(enter).toHaveAttribute('aria-busy', 'true');

    expect(calls).toBe(1);

    await page.getByRole('link', { name: 'Google or password' }).click();

    await expect(page.getByRole('heading', { name: 'Other ways to sign in' })).toBeVisible();

    await expect.poll(() => canceled).toBe(true);
  });

  test('keeps the entry and fallback choices available while offline', async ({ page, context }) => {
    await page.goto(signInDestination());

    const enter = page.getByRole('button', { name: 'Sign in', exact: true });

    await expect(enter).toBeEnabled();

    await context.setOffline(true);

    try {
      await enter.click();

      await expect(page.getByRole('alert')).toBeVisible();

      await expect(enter).toBeEnabled();

      await expect(page.getByRole('link', { name: 'Google or password' })).toBeVisible();

      await expect(page.locator('[data-opening-field], [data-opening-mark]')).toHaveCount(0);
    } finally {
      await context.setOffline(false);
    }
  });
});
