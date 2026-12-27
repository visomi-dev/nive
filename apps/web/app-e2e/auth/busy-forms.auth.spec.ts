/* eslint playwright/expect-expect: ["warn", {
  "assertFunctionNames": ["expect", "checkBusy", "checkAutomaticBusy"]
}] */
import type { Locator, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { confirmationCopy, confirmChange } from './support/change-confirmation';
import {
  expect,
  expectOneTimeCode,
  test,
  address,
  password,
  signup,
  submitEmailEntry,
  logout,
  passwordStart,
  completeAuthRequest,
  requestRecoveryCode,
  surfacePath,
} from './support/fixtures';

async function pendingAccount(page: Page, locale: string): Promise<string> {
  const email = address();

  await page.goto(surfacePath('auth', `/${locale}/auth/sign-up/password`));

  await page.locator('input[type="email"]').fill(email);

  await page.locator('#account-password').fill(password);

  await completeAuthRequest(page, 'password/sign-up', () => page.locator('button[type="submit"]').click());

  await expect(page.locator('#verification-code')).toBeEnabled();

  return email;
}

async function localizePasswordChallenge(page: Page, locale: string, email: string): Promise<void> {
  if (locale !== 'es') {
    return;
  }

  // Changing locales restarts this sensitive step; request a fresh localized challenge.
  await page.goto(surfacePath('auth', '/es/auth/sign-in/password'));

  await page.locator('input[type="email"]').fill(email);

  await page.locator('#account-password').fill(password);

  await page.locator('button[type="submit"]').click();
}

async function fillSignupPassword(page: Page, path: string): Promise<void> {
  if (path === 'sign-up/password') {
    await page.locator('#account-password').fill(password);
  }
}

async function fillResetPassword(page: Page, flow: string): Promise<void> {
  if (flow === 'reset') {
    await page.locator('#reset-password').fill(password);
  }
}

async function checkBusy(page: Page, button: Locator, endpoint: string, screenshot: string): Promise<void> {
  await expect(button).toBeEnabled();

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

    await expect.poll(() => requests).toBe(1);

    await expect(page.locator('button[aria-busy="true"]')).toHaveCount(1);

    await expect(page.locator('app-auth-feedback [appUI="loader"]')).toHaveCount(0);

    await expect(page.locator('[aria-live=polite][data-button-progress]')).toHaveText(/Working on it|En curso/);

    const during = await button.boundingBox();

    expect(during?.width).toBe(before?.width);
    expect(during?.height).toBe(before?.height);

    const indicator = await button.evaluate((element) => {
      const style = getComputedStyle(element, '::after');

      return { mask: style.maskImage, visibility: style.visibility, width: style.width, height: style.height };
    });

    expect(indicator.mask).toMatch(/nive-loader-(?:still|smil)/);
    expect(indicator.visibility).toBe('visible');
    expect(indicator.width).toBe('16px');
    expect(indicator.height).toBe('16px');

    await button.evaluate((element: HTMLButtonElement) => element.click());

    expect(requests).toBe(1);

    await page.screenshot({ path: test.info().outputPath(screenshot), animations: 'disabled' });
  } finally {
    release();
  }

  await expect(button).toHaveAttribute('aria-busy', 'false');

  if (endpoint === 'challenges/resend') {
    await expect(button).toBeDisabled();

    await page.clock.fastForward(61_000);
  }

  await expect(button).toBeEnabled();

  await expect(page.locator('[data-action-error]')).toBeFocused();
}

async function checkAutomaticBusy(page: Page, code: string, endpoint: string, screenshot: string): Promise<void> {
  const form = page.locator('app-code-entry form');
  const input = form.locator('#verification-code');
  const status = page.getByRole('status').filter({ hasText: /Verifying code|Verificando el código/ });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;

  await expect(input).toBeEnabled();

  await expect(form.getByRole('button')).toHaveCount(0);

  await page.route(`**/auth/${endpoint}`, async (route) => {
    requests++;

    await gate;

    await route.fulfill({ status: 400, json: { error: 'invalid_credentials' } });
  });

  try {
    await input.fill(code);

    await expect(form).toHaveAttribute('aria-busy', 'true');

    await expect(input).toBeDisabled();

    await expect(status).toBeVisible();

    await expect(page.locator('[data-button-progress]')).toBeEmpty();

    await expect(status.locator('[appUI="loader"]')).toBeVisible();

    await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0);

    await expect.poll(() => requests).toBe(1);

    await input.dispatchEvent('input');

    expect(requests).toBe(1);

    await page.screenshot({ path: test.info().outputPath(screenshot), animations: 'disabled' });
  } finally {
    release();
  }

  await expect(form).toHaveAttribute('aria-busy', 'false');

  await expect(status).toHaveCount(0);

  await expect(input).toBeEnabled();

  await expect(page.locator('[data-action-error]')).toBeFocused();
}

for (const locale of ['en', 'es']) {
  for (const theme of ['light', 'dark'] as const) {
    test.describe(`${locale} ${theme} form progress`, () => {
      test.beforeEach(async ({ page }) => {
        await page.setViewportSize({ width: theme === 'light' ? 320 : 1280, height: 900 });

        await page.emulateMedia({ colorScheme: theme, reducedMotion: theme === 'light' ? 'reduce' : 'no-preference' });
      });

      for (const [surface, path, endpoint, area] of [
        ['vault', 'passkey/sign-up', 'passkeys/combined/registration/options', { tag: '@sign-up' }],
        ['auth', 'auth/sign-up/password', 'password/sign-up', { tag: '@sign-up' }],
        ['auth', 'auth/forgot-password', 'password/reset/request', { tag: '@pwd-reset' }],
        ['auth', 'auth/recovery', 'recovery/request', { tag: '@recovery-codes' }],
        ['auth', 'auth/device-approval', 'device-approval/request', { tag: '@devices' }],
      ] as const) {
        test(`${path} keeps progress in its initiating button`, area, async ({ page, browserName }) => {
          // eslint-disable-next-line playwright/no-skipped-test -- WebAuthn coverage uses Chromium.
          test.skip(
            path === 'passkey/sign-up' && browserName !== 'chromium',
            'Passkey browser coverage uses Chromium.',
          );

          await page.goto(surfacePath(surface, `/${locale}/${path}`));

          await page.locator('input[type="email"]').fill(address());

          await fillSignupPassword(page, path.replace(/^auth\//, ''));

          await checkBusy(
            page,
            page.locator('button[type="submit"]'),
            endpoint,
            `${path.replaceAll('/', '-')}-busy.png`,
          );
        });
      }

      test(
        'passkey cancellation restores the initiating button',
        { tag: '@sign-up' },
        async ({ page, browserName }) => {
          // eslint-disable-next-line playwright/no-skipped-test -- WebAuthn coverage uses Chromium.
          test.skip(browserName !== 'chromium', 'Passkey browser coverage uses Chromium.');

          await page.addInitScript(() => {
            Object.defineProperty(navigator.credentials, 'create', {
              configurable: true,
              value: () =>
                new Promise((_resolve, reject) => {
                  (window as Window & { cancelSyntheticPasskey?: () => void }).cancelSyntheticPasskey = () =>
                    reject(new DOMException('Synthetic cancellation', 'NotAllowedError'));
                }),
            });
          });

          await page.goto(surfacePath('vault', `/${locale}/passkey/sign-up`));

          await page.locator('input[type="email"]').fill(address());

          const button = page.locator('button[type="submit"]');

          await expect(button).toHaveText(locale === 'es' ? 'Crear mi llave de acceso' : 'Create my passkey');

          const before = await button.boundingBox();

          await button.click();

          await expect(button).toHaveAttribute('aria-busy', 'true');

          await expect
            .poll(() =>
              page.evaluate(
                () => typeof (window as Window & { cancelSyntheticPasskey?: () => void }).cancelSyntheticPasskey,
              ),
            )
            .toBe('function');

          await expect(page.locator('app-auth-feedback [appUI="loader"]')).toHaveCount(0);

          await page.evaluate(() => {
            (window as Window & { cancelSyntheticPasskey?: () => void }).cancelSyntheticPasskey!();
          });

          await expect(button).toBeEnabled();

          await expect(button).toHaveAttribute('aria-busy', 'false');

          await expect(page.locator('[data-action-error]')).toBeFocused();

          const after = await button.boundingBox();

          expect(after?.width).toBe(before?.width);
          expect(after?.height).toBe(before?.height);

          await expect(page).toHaveURL(surfacePath('vault', `/${locale}/passkey/sign-up`));
        },
      );

      test('email verification does not mark sign-out busy', { tag: '@otp' }, async ({ page }) => {
        await pendingAccount(page, locale);

        await checkAutomaticBusy(page, '001234', 'email/verify', 'verify-email-busy.png');
      });

      test('resend keeps its own progress and accessible announcement', { tag: '@otp' }, async ({ page }) => {
        await page.clock.install();

        await pendingAccount(page, locale);

        await page.clock.fastForward(61_000);

        await checkBusy(page, page.locator('app-resend-code button'), 'challenges/resend', 'resend-busy.png');
      });

      for (const flow of ['reset', 'recovery'] as const) {
        const area = flow === 'reset' ? { tag: '@pwd-reset' } : { tag: '@recovery-codes' };

        test(`${flow} code form keeps progress in its submit button`, area, async ({ page }) => {
          const email = await signup(page);

          await logout(page);

          await requestRecoveryCode(page, email, flow, locale);

          const input = page.locator(flow === 'reset' ? '#reset-code' : '#recovery-email-code');

          await expect(input).toBeEnabled();

          await expectOneTimeCode(input);

          const factorKind = page.locator('select');
          const factor = page.locator(flow === 'reset' ? '#reset-factor' : '#recovery-factor');

          await factorKind.selectOption('totp');

          await expectOneTimeCode(factor);

          await factor.fill('001');

          await factorKind.selectOption('recovery_code');

          await expect(factor).toHaveValue('');

          await expectOneTimeCode(factor, 'text');

          await factor.fill('SYNTHETIC-BACKUP');

          await factorKind.selectOption('totp');

          await expect(factor).toHaveValue('');

          await factorKind.selectOption('none');

          const code = await readMailCode(email);

          await input.fill(code);

          await fillResetPassword(page, flow);

          await checkBusy(
            page,
            page.locator('button[type="submit"]'),
            flow === 'reset' ? 'password/reset/complete' : 'recovery/verify',
            `${flow}-verify-busy.png`,
          );
        });
      }

      test('reauthentication marks only the password submit button', { tag: '@pwd-auth' }, async ({ page }) => {
        await signup(page);

        await page.goto(surfacePath('auth', `/${locale}/auth/reauthenticate`));

        await page.locator('#reauth-password').fill(password);

        await checkBusy(page, page.locator('button[type="submit"]'), 'reauth/password/start', 'reauth-busy.png');
      });

      test('password changes keep progress in the save button', { tag: '@pwd-auth' }, async ({ page }) => {
        const email = await signup(page);

        await page.goto(surfacePath('app', `/${locale}/security/password`));

        await page
          .getByRole('button', { name: locale === 'es' ? 'Cambiar contraseña' : 'Change password', exact: true })
          .click();

        await confirmChange(page, { email }, locale);

        await page.locator('#manage-password').fill(password);

        await checkBusy(page, page.locator('button[type="submit"]'), 'password/change', 'password-change-busy.png');
      });

      test('account email confirmation keeps progress in its submit button', { tag: '@otp' }, async ({ page }) => {
        const email = await signup(page);
        const copy = confirmationCopy(locale);

        await page.goto(surfacePath('app', `/${locale}/account`));

        await submitEmailEntry(page, address());

        await expect(page.getByLabel(copy.code, { exact: true })).toBeEditable();

        const code = await readMailCode(email);

        await page.getByLabel(copy.code, { exact: true }).fill(code);

        await checkBusy(
          page,
          page.getByRole('button', { name: copy.confirm, exact: true }),
          'change-proof/verify',
          'change-email-busy.png',
        );
      });

      test(
        'new-device email verification announces progress without a submit button',
        { tag: '@otp' },
        async ({ page }) => {
          const email = await signup(page);

          await logout(page);

          await passwordStart(page, email);

          await localizePasswordChallenge(page, locale, email);

          const code = await readMailCode(email);

          await checkAutomaticBusy(page, code, 'password/verify', 'password-verify-busy.png');
        },
      );
    });
  }
}
