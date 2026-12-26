import type { Page } from '@playwright/test';

import { expect, test, passkeyEntry, password, surfacePath } from './support/fixtures';
import { pinSignInOnlyProviders } from './support/sign-in-providers';

for (const locale of ['en', 'es'] as const) {
  for (const method of ['passkey', 'password'] as const) {
    const suffix = method === 'password' ? '/password' : '';
    const combined = method === 'passkey' && passkeyEntry;
    let endpoint = 'password/sign-in';

    if (method === 'passkey') {
      endpoint = combined ? 'passkeys/combined/authentication/options' : 'passkeys/authentication/options';
    }

    const signInPath = combined ? '/passkey/sign-in' : `/auth/sign-in${suffix}`;
    const labels = {
      en: { passkey: 'Sign in with a passkey', password: 'Sign in' },
      es: { passkey: 'Entrar con llave de acceso', password: 'Entrar' },
    } as const;
    const name = labels[locale][combined ? 'password' : method];
    const emailLabel = locale === 'en' ? 'Email address' : 'Correo electrónico';
    const pinProviders = method === 'passkey' ? pinSignInOnlyProviders : undefined;
    const prepare =
      method === 'password'
        ? async (page: Page) => {
            await page.getByLabel(emailLabel, { exact: true }).fill('loading@example.test');

            await page.locator('#account-password').fill(password);
          }
        : undefined;

    test(
      `${locale} ${method} sign-in keeps progress inside the active button`,
      { tag: '@shell' },
      async ({ page, browserName }, info) => {
        // eslint-disable-next-line playwright/no-skipped-test -- Match the existing Chromium-only WebAuthn coverage.
        test.skip(method === 'passkey' && browserName !== 'chromium', 'Passkey browser coverage uses Chromium.');
        const failures: string[] = [];

        page.on('pageerror', (error) => failures.push(error.name));
        page.on('console', (message) => {
          if (message.type() === 'error') {
            failures.push(message.text());
          }
        });

        await page.addInitScript(() => {
          document.addEventListener('securitypolicyviolation', (event) =>
            document.documentElement.setAttribute(
              'data-csp-violation',
              `${event.effectiveDirective} ${event.blockedURI}`,
            ),
          );
        });

        await page.setViewportSize({ width: 390, height: 844 });

        await page.emulateMedia({ reducedMotion: 'no-preference' });

        let hydrate!: () => void;
        const hydration = new Promise<void>((resolve) => {
          hydrate = resolve;
        });

        await page.route(
          /\/main-[^/]+\.js$/,
          async (route) => {
            await hydration;

            await route.continue();
          },
          { times: 1 },
        );

        const button = page.getByRole('button', { name, exact: true });

        await pinProviders?.(page);

        try {
          await page.goto(surfacePath(combined ? 'vault' : 'auth', `/${locale}${signInPath}`), { waitUntil: 'commit' });

          await expect(button).toBeDisabled();

          await expect(page.locator('app-auth-feedback [appUI="loader"], button[aria-busy="true"]')).toHaveCount(0);

          await expect(page.locator('[data-button-progress]')).toBeEmpty();
        } finally {
          hydrate();
        }

        await prepare?.(page);

        await expect(page.locator('html')).not.toHaveAttribute('data-csp-violation');

        await expect(button).toBeEnabled();

        await expect(page.locator('app-auth-feedback [appUI="loader"], button[aria-busy="true"]')).toHaveCount(0);

        await expect(page.locator('[data-button-progress]')).toBeEmpty();

        await page.evaluate(() => document.fonts.ready);

        const before = await button.boundingBox();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let requests = 0;

        await page.route(`**/auth/${endpoint}`, async (route) => {
          requests++;

          await gate;

          await route.fulfill({ status: 400, json: { error: 'invalid_credentials' } });
        });

        try {
          await button.focus();

          await button.press('Enter');

          await expect(button).toHaveAttribute('aria-busy', 'true');

          await expect(button).toHaveAttribute('aria-disabled', 'true');

          await expect(button).toBeFocused();

          await expect(button).toHaveText(name);

          await expect.poll(() => requests).toBe(1);

          const spinner = await button.evaluate((element) => {
            const style = getComputedStyle(element, '::after');

            return {
              content: style.content,
              width: style.width,
              height: style.height,
              mask: style.maskImage,
              ink: style.backgroundColor,
              color: getComputedStyle(element).color,
            };
          });

          expect(spinner.content).toBe('""');
          expect(spinner.width).toBe('16px');
          expect(spinner.height).toBe('16px');
          expect(spinner.mask).toContain('nive-loader-smil');
          expect(spinner.ink).toBe(spinner.color);
          const during = await button.boundingBox();

          expect(during?.width).toBe(before?.width);
          expect(during?.height).toBe(before?.height);

          await expect(page.locator('app-auth-feedback [appUI="loader"]')).toHaveCount(0);

          await expect(page.locator('[aria-live=polite][data-button-progress]')).toHaveText(/Working on it|En curso/);

          expect(failures).toEqual([]);
          const firstFrame = await button.screenshot({ caret: 'initial' });

          await expect
            .poll(async () => {
              const frame = await button.screenshot({ caret: 'initial' });

              return !frame.equals(firstFrame);
            })
            .toBe(true);

          await page.screenshot({ path: info.outputPath(`${locale}-${method}-loading.png`), caret: 'initial' });

          await page.emulateMedia({ reducedMotion: 'reduce' });

          const reducedMask = await button.evaluate((element) => getComputedStyle(element, '::after').maskImage);

          expect(reducedMask).toContain('nive-loader-still');

          await page.screenshot({ path: info.outputPath(`${locale}-${method}-static.png`), caret: 'initial' });

          await button.evaluate((element: HTMLButtonElement) => element.click());

          expect(requests).toBe(1);
        } finally {
          release();
        }

        await expect(button).toBeEnabled();

        await expect(button).toHaveAttribute('aria-busy', 'false');

        await expect(page.locator('[data-action-error]')).toBeFocused();

        const stopped = await button.evaluate((element) => getComputedStyle(element, '::after').visibility);

        expect(stopped).toBe('hidden');
      },
    );
  }
}
