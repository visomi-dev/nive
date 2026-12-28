import { join } from 'node:path';

import type { BrowserContext, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';
import { generate } from 'otplib';

import { confirmChange } from './support/change-confirmation';
import {
  address,
  authClientHeaders,
  expect,
  isolatedPool,
  signInDestination,
  surfacePath,
  test,
  virtualPasskey,
} from './support/fixtures';
import { inspectCredential, signIn } from './support/combined-passkey';
import { saveShortPlan, shortSignup, useDeferredRecoveryFixture } from './support/short-signup';
import { button, heading } from './support/welcome';

const evidence = process.env['PASSKEY_RECOVERY_SCREENSHOTS'];
const backupWords = '[data-vault-recovery-words] li';
const copy = {
  en: {
    email: 'Email address',
    start: 'I can’t get into my account',
    send: 'Send an email code',
    code: 'Verification code',
    verify: 'Verify',
  },
  es: {
    email: 'Correo electrónico',
    start: 'No puedo entrar a mi cuenta',
    send: 'Enviar un código por correo',
    code: 'Código de verificación',
    verify: 'Verificar',
  },
} as const;

test.use({ viewport: { width: 390, height: 844 }, colorScheme: 'light' });

async function shot(page: Page, name: string) {
  if (!evidence) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  const containsEntry = await page
    .locator('input[type="email"], input[autocomplete="one-time-code"], textarea')
    .evaluateAll((inputs) =>
      inputs.some((input) => (input as HTMLInputElement | HTMLTextAreaElement).value.length > 0),
    );

  expect(containsEntry).toBe(false);

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });

    await page.setViewportSize({ width: 320, height: 844 });

    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.setViewportSize({ width: 390, height: 844 });

    await page.screenshot({
      path: join(evidence, colorScheme, `${name}.png`),
      animations: 'disabled',
      mask: [page.locator('[data-vault-recovery-words]')],
    });
  }

  await page.emulateMedia({ colorScheme: 'light' });
}

async function newRecoveryPage(context: BrowserContext) {
  const page = await context.newPage();

  await page.setExtraHTTPHeaders(authClientHeaders());

  return page;
}

async function ageAuthenticator(email: string): Promise<void> {
  const pool = await isolatedPool();

  try {
    const result = await pool.query(
      "UPDATE auth_totp_enrollments SET activated_at = now() - interval '25 hours' WHERE user_id = (SELECT id FROM auth_users WHERE email = $1) AND status = 'active'",
      [email],
    );

    expect(result.rowCount).toBe(1);
  } finally {
    await pool.end();
  }
}

async function requestCode(page: Page, email: string, locale: keyof typeof copy, capture = false) {
  const labels = copy[locale];

  await page.goto(signInDestination(locale));

  if (capture) {
    await expect(page.getByRole('link', { name: labels.start, exact: true })).toBeVisible();

    await shot(page, '00-sign-in');
  }

  await page.getByRole('link', { name: labels.start, exact: true }).click();

  await expect(page).toHaveURL(surfacePath('vault', `/${locale}/passkey/recovery`));

  await expect(button(page, labels.send)).toBeEnabled();

  if (capture) {
    await shot(page, '01-email');
  }

  const previous = await readMailCode(email);

  await page.getByLabel(labels.email, { exact: true }).fill(email);

  await button(page, labels.send).click();

  await expect(page.getByLabel(labels.code, { exact: true })).toBeVisible();

  await expect
    .poll(async () => {
      const current = await readMailCode(email);

      return current !== previous;
    })
    .toBe(true);

  return readMailCode(email);
}

async function verify(page: Page, code: string, locale: keyof typeof copy) {
  await page.getByLabel(copy[locale].code, { exact: true }).fill(code);

  await button(page, copy[locale].verify).click();
}

test.describe('Vault passkey recovery', { tag: ['@passkeys', '@recovery', '@totp', '@session'] }, () => {
  // eslint-disable-next-line playwright/no-skipped-test -- Chromium provides a disposable WebAuthn authenticator.
  test.skip(({ browserName }) => browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

  test('recovers a lost passkey across reload and tab closure and opens data with the words', async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const account = await shortSignup(page, 'passkey', 'en', false);
    let phrase = '';

    await saveShortPlan(page, {
      ...account,
      async take(step) {
        if (step !== 'vault-words') {
          return;
        }

        const words = await page.locator(backupWords).allTextContents();

        phrase = words.map((word) => word.trim()).join(' ');
      },
    });

    const [lost] = await account.keys!.credentialIds();

    await account.keys!.cdp.send('WebAuthn.removeCredential', {
      authenticatorId: account.keys!.authenticatorId,
      credentialId: lost,
    });

    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });

    try {
      const recovery = await newRecoveryPage(context);
      const code = await requestCode(recovery, account.email, 'es', true);

      await shot(recovery, '02-email-code');

      await expect(recovery.getByText(/Puedes pedir otro código en \d+ s/)).toBeVisible();

      await verify(recovery, code === '000000' ? '111111' : '000000', 'es');

      await expect(recovery.getByRole('alert')).toContainText('Revisa el código del correo');

      await shot(recovery, '03-wrong-code');

      await recovery.reload();

      await expect(recovery.getByLabel(copy.es.code, { exact: true })).toHaveValue('');

      await verify(recovery, code, 'es');

      await expect(heading(recovery, '¿Guardaste tus 12 palabras?')).toBeVisible();

      await expect(recovery.getByText('Ya configuraste tus 12 palabras.')).toBeVisible();

      await shot(recovery, '05-checklist');

      await recovery.goBack();

      await recovery.getByRole('link', { name: copy.es.start, exact: true }).click();

      await expect(button(recovery, 'Continuar la recuperación')).toBeEnabled();

      await recovery.close();

      const resumed = await newRecoveryPage(context);

      await resumed.goto(surfacePath('vault', '/app/es/passkey/recovery'));

      const resume = button(resumed, 'Continuar la recuperación');

      await expect(resume).toBeEnabled();

      await shot(resumed, '06-resume');

      await resume.click();

      await button(resumed, 'Continuar').click();

      await expect(
        resumed.getByText('Usa tu huella, tu rostro o el PIN de tu teléfono.', { exact: true }),
      ).toBeVisible();

      await shot(resumed, '07-create');

      await resumed.evaluate(() => Object.defineProperty(navigator, 'onLine', { configurable: true, value: false }));

      await button(resumed, 'Crear mi nueva llave de acceso').click();

      await expect(resumed.getByRole('alert')).toContainText('Revisa tu conexión');

      await shot(resumed, '07a-offline');

      await resumed.evaluate(() => Reflect.deleteProperty(navigator, 'onLine'));

      await resumed.evaluate(() => {
        const create = navigator.credentials.create.bind(navigator.credentials);
        let prompts = 0;

        navigator.credentials.create = () => {
          if (prompts++ === 0) {
            return Promise.reject(new DOMException('', 'NotSupportedError'));
          }

          navigator.credentials.create = create;

          return Promise.reject(new DOMException('', 'NotAllowedError'));
        };
      });

      await button(resumed, 'Crear mi nueva llave de acceso').click();

      await expect(resumed.getByRole('alert')).toContainText('Usa otro navegador que admita llaves de acceso');

      await shot(resumed, '07b-passkey-unavailable');

      await button(resumed, 'Crear mi nueva llave de acceso').click();

      await expect(resumed.getByRole('alert')).toContainText('Se cerró la solicitud');

      await shot(resumed, '08-dismissed');

      const keys = await virtualPasskey(resumed);
      const staged = resumed.waitForResponse('**/passkeys/change/replace/registration/verify');

      await button(resumed, 'Crear mi nueva llave de acceso').click();

      const stagedResponse = await staged;

      expect(stagedResponse.ok()).toBe(true);
      inspectCredential(stagedResponse.request(), true, true);

      await expect(button(resumed, 'Confirmar mi nueva llave de acceso')).toBeEnabled();

      await shot(resumed, '09-confirm');

      await resumed.reload();

      await resume.click();

      await button(resumed, 'Continuar').click();

      const committed = resumed.waitForResponse('**/passkeys/change/replace/commit');

      await button(resumed, 'Confirmar mi nueva llave de acceso').click();

      const result = await committed;

      expect(result.ok()).toBe(true);
      inspectCredential(result.request(), false, true);

      await expect(keys.credentialIds()).resolves.toHaveLength(1);

      const useWords = resumed.getByRole('link', { name: 'Usa tus 12 palabras', exact: true });

      await expect(useWords).toBeVisible();

      await expect(resumed.getByRole('link', { name: 'Conectar con otro dispositivo', exact: true })).toBeVisible();

      await shot(resumed, '10-unlock-choices');

      await useWords.click();

      const words = resumed.getByLabel('Tus 12 palabras', { exact: true });

      await expect(words).toBeVisible();

      await shot(resumed, '11-restore-words');

      await words.fill(phrase);

      await button(resumed, 'Recuperar con huella o rostro').click();

      const unlocked = resumed.getByRole('link', { name: 'Desbloquea tu bóveda', exact: true });

      await expect(unlocked).toBeVisible();

      await shot(resumed, '13-vault-recovered');

      await unlocked.click();

      await expect(resumed).toHaveURL(surfacePath('vault', '/app/es/personal'));

      await expect(resumed.locator('app-personal-finance')).toBeVisible();

      const storageIsClean = await resumed.evaluate(
        ([email, emailCode, recoveryPhrase]) =>
          [email, emailCode, recoveryPhrase].every(
            (secret) => !JSON.stringify({ ...localStorage, ...sessionStorage }).includes(secret),
          ),
        [account.email, code, phrase],
      );

      expect(storageIsClean).toBe(true);
    } finally {
      await context.close();
    }
  });

  test('offers a fresh code after exhausting attempts or letting the code expire', async ({ page }) => {
    await page.goto(surfacePath('vault', '/app/es/passkey/recovery'));

    await page.getByLabel(copy.es.email, { exact: true }).fill(address());

    await button(page, copy.es.send).click();

    for (let attempt = 1; attempt <= 5; attempt++) {
      const denied = page.waitForResponse('**/auth/passkeys/recovery/verify');

      await verify(page, '000000', 'es');

      const rejection = await denied;

      expect(rejection.ok()).toBe(false);

      await expect(page.getByRole('alert')).toContainText(
        attempt === 5 ? 'Ya usaste tus intentos' : 'Revisa el código del correo',
      );
    }

    await expect(page.getByLabel(copy.es.code, { exact: true })).toHaveCount(0);

    await shot(page, '14-exhausted-code');

    await page.clock.install();

    await page.clock.fastForward('01:01');

    await button(page, 'Pedir otro código').click();

    await expect(page.getByLabel(copy.es.code, { exact: true })).toBeVisible();

    await page.clock.fastForward('10:01');

    await expect(page.getByText('Venció tu código. Pide otro.')).toBeVisible();

    await expect(button(page, 'Pedir otro código')).toBeEnabled();

    await shot(page, '15-expired-code');
  });

  test('blocks creation without a saved copy and can cancel the restricted session', async ({ page, browser }) => {
    await useDeferredRecoveryFixture(page, false);

    const account = await shortSignup(page, 'passkey', 'en', false);

    await saveShortPlan(page, account);

    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });

    try {
      const recovery = await newRecoveryPage(context);
      const code = await requestCode(recovery, account.email, 'es');

      await verify(recovery, code, 'es');

      await expect(recovery.getByText('Faltan tus 12 palabras.')).toBeVisible();

      await expect(recovery.getByText(/Guarda tus 12 palabras en un dispositivo vinculado/)).toBeVisible();

      await expect(button(recovery, 'Crear mi nueva llave de acceso')).toHaveCount(0);

      await shot(recovery, '12-missing-copy');

      await button(recovery, 'Empezar de nuevo').click();

      await expect(button(recovery, copy.es.send)).toBeEnabled();

      const session = await recovery.request.get(surfacePath('vault', '/api/auth/session'));
      const snapshot = await session.json();

      expect(session.ok()).toBe(true);
      expect(snapshot.access).toBe('anonymous');
    } finally {
      await context.close();
    }
  });

  test('accepts the authenticator app as a second step at 320px', async ({ page, browser }) => {
    test.setTimeout(120_000);
    const account = await shortSignup(page, 'passkey', 'en', false);

    await signIn(page, '/security/totp');

    await expect(page).toHaveURL(surfacePath('app', '/app/en/security/totp'), { timeout: 15_000 });

    await button(page, 'Set up authenticator').click();

    await confirmChange(page, { passkey: true });

    const manualKey = page.locator('app-manage-totp code');

    await expect(manualKey).not.toBeEmpty();

    const secret = await manualKey.innerText();
    const setupCode = await generate({ secret });

    await page.getByLabel(copy.en.code, { exact: true }).fill(setupCode);

    await button(page, copy.en.verify).click();

    await expect(page.locator('app-backup-display li')).toHaveCount(10);

    await ageAuthenticator(account.email);

    const context = await browser.newContext({ viewport: { width: 320, height: 844 }, colorScheme: 'dark' });

    try {
      const recovery = await newRecoveryPage(context);
      const code = await requestCode(recovery, account.email, 'en');

      await verify(recovery, code, 'en');

      const factor = button(recovery, 'Use your authenticator app');

      await expect(factor).toBeVisible();

      await factor.click();

      await expect(heading(recovery, 'Your authenticator code')).toBeFocused();

      const fits = await recovery.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

      expect(fits).toBe(true);

      await recovery.setViewportSize({ width: 390, height: 844 });

      await recovery.goto(surfacePath('vault', '/app/es/passkey/recovery'));

      await verify(recovery, code, 'es');

      await button(recovery, 'Usar mi app de autenticación').click();

      await expect(heading(recovery, 'Tu código de autenticación')).toBeFocused();

      await shot(recovery, '04-authenticator');

      await button(recovery, 'Usar un código de recuperación').click();

      await shot(recovery, '04b-account-recovery-code');

      await button(recovery, 'Usar mi app de autenticación').click();

      await expect(recovery.getByLabel(copy.es.code, { exact: true })).toHaveAttribute('inputmode', 'numeric');

      await expect
        .poll(
          async () => {
            const current = await generate({ secret });

            return current !== setupCode;
          },
          { timeout: 35_000 },
        )
        .toBe(true);

      const authenticatorCode = await generate({ secret });

      await verify(recovery, authenticatorCode, 'es');

      await expect(heading(recovery, '¿Guardaste tus 12 palabras?')).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
