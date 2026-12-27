/* eslint-disable playwright/no-conditional-in-test, playwright/no-conditional-expect -- Parameterized cases. */
import { randomUUID } from 'node:crypto';

import { readMailCode } from '@visomi-stack/dev-testing';
import type { Page } from '@playwright/test';
import { generate } from 'otplib';

import { confirmationCopy, confirmChange, openPasskeyConfirmation } from './support/change-confirmation';
import { button } from './support/combined-passkey';
import {
  address,
  authClientHeaders,
  expect,
  expectNoVaultFrame,
  isolatedPool,
  signInDestination,
  signup,
  submitEmailEntry,
  surfacePath,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import { shortSignup } from './support/short-signup';

const area = { tag: ['@security-ui', '@passkeys', '@otp'] };

async function noOverflow(page: Page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

  expect(fits).toBe(true);
}

async function startApp(page: Page, locale: 'en' | 'es' = 'en') {
  const { email } = await shortSignup(page, 'passkey', locale, false);

  await page.goto(signInDestination(locale, '/security/password', true));

  await button(page, locale === 'es' ? 'Entrar' : 'Sign in').click();

  await expect(page).toHaveURL(surfacePath('app', `/${locale}/security/password`));

  await button(page, locale === 'es' ? 'Agregar contraseña' : 'Add a password').click();

  return email;
}

async function rejectVaultPrompts(page: Page, count: number) {
  let attempts = 0;

  await page.exposeFunction('rejectVaultPrompt', () => ++attempts <= count);

  await page.addInitScript(() => {
    if (!location.pathname.endsWith('/vault/change-proof')) {
      return;
    }

    const get = navigator.credentials.get.bind(navigator.credentials);

    navigator.credentials.get = async (options) => {
      const reject = (window as Window & { rejectVaultPrompt?: () => Promise<boolean> }).rejectVaultPrompt;
      const refused = await reject?.();

      if (refused) {
        throw new DOMException('Synthetic refusal', 'NotAllowedError');
      }

      return get(options);
    };
  });

  return () => attempts;
}

async function rejectVaultAssertions(page: Page) {
  await page.route('**/change-proof/vault/verify', async (route) => {
    const body = route.request().postDataJSON();
    const id = Buffer.alloc(32, 42).toString('base64url');

    await route.continue({ postData: { ...body, response: { ...body.response, id, rawId: id } } });
  });
}

for (const locale of ['en', 'es'] as const) {
  test(
    `returns from Vault to the App password step in ${locale}`,
    area,
    async ({ page, context, browserName }, info) => {
      // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

      const prompts: boolean[] = [];
      const vaultWrites: string[] = [];
      let releasePrompt!: () => void;
      const prompt = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });

      await page.exposeFunction('recordChangeProofPrompt', async (prf: boolean) => {
        prompts.push(prf);

        await prompt;
      });

      await page.addInitScript(() => {
        if (!location.pathname.endsWith('/vault/change-proof')) {
          return;
        }

        const get = navigator.credentials.get.bind(navigator.credentials);

        navigator.credentials.get = async (options) => {
          const report = (window as Window & { recordChangeProofPrompt?: (prf: boolean) => Promise<void> })
            .recordChangeProofPrompt;

          await report?.(Boolean(options?.publicKey?.extensions?.prf));

          return get(options);
        };
      });

      page.on('request', (request) => {
        if (new URL(request.url()).pathname.startsWith('/api/vault')) {
          vaultWrites.push(request.method());
        }
      });

      await startApp(page, locale);

      vaultWrites.length = 0;

      if (locale === 'es') {
        await context.clearCookies({ name: 'visomi.sid', domain: 'vault.nive.localhost' });

        await page.setViewportSize({ width: 320, height: 740 });
      }

      await openPasskeyConfirmation(page, locale);

      await expectNoVaultFrame(page);

      await expect(page.getByRole('heading', { name: confirmationCopy(locale).heading })).toBeFocused();

      await noOverflow(page);

      if (locale === 'es') {
        await page.setViewportSize({ width: 390, height: 844 });

        await page.emulateMedia({ colorScheme: 'light' });
      }

      await expect.poll(() => prompts).toEqual([false]);

      releasePrompt();

      await expect(page).toHaveURL(surfacePath('app', `/${locale}/security/password`));

      await expect(
        page.getByRole('heading', { name: locale === 'es' ? 'Nueva contraseña' : 'New password' }),
      ).toBeFocused();

      if (locale === 'es') {
        await page.screenshot({ path: info.outputPath('password-entry-390.png'), animations: 'disabled' });
      }

      expect(prompts).toEqual([false]);
      expect(vaultWrites).toHaveLength(0);
      const stored = await page.evaluate(() => sessionStorage.getItem('nive.change-proof'));

      expect(stored).toBeNull();

      await page.goBack();

      await expect(page).toHaveURL(surfacePath('app', `/${locale}/security/password`));

      const hash = await page.evaluate(() => location.hash);

      expect(hash).toBe('');
    },
  );
}

test('returns to Auth before loading the Google button', area, async ({ page, browserName }, info) => {
  test.slow();
  // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
  test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

  const { email } = await shortSignup(page, 'passkey', 'en', false);

  await page.goto(surfacePath('vault', '/en/passkey/sign-in?to=auth&signedOut=1'));

  await button(page, 'Sign in').click();

  await expect(page).toHaveURL(/\/en\/welcome/);

  const providerId = randomUUID();

  await page.route(/^https:\/\/accounts\.google\.com\/gsi\/client(?:\?|$)/, (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.google = { accounts: { id: {
        initialize(options) { this.options = options; },
        cancel() {},
        renderButton(node) {
          const button = document.createElement('button');
          button.textContent = 'Synthetic Google account';
          button.onclick = () => this.options.callback({
            credential: ['synthetic-email', this.options.nonce, '${providerId}'].join('.')
          });
          node.append(button);
        }
      } } };`,
    }),
  );

  await page.goto(surfacePath('auth', '/es/auth/google/link'));

  let googleStarted = 0;

  page.on('request', (request) => {
    if (request.url().endsWith('/google/start')) {
      googleStarted++;
    }
  });

  await button(page, 'Vincular Google').click();

  expect(googleStarted).toBe(0);

  await expect(button(page, 'Confirmar con llave de acceso')).toBeEnabled();

  await page.screenshot({ path: info.outputPath('google-link-confirm-390.png'), animations: 'disabled' });

  const start = page.waitForResponse('**/google/start');

  await confirmChange(page, { passkey: true }, 'es');

  await expect(page).toHaveURL(surfacePath('auth', '/es/auth/google/link'));

  const started = await start;

  expect(started.ok()).toBe(true);
  expect(googleStarted).toBe(1);
  const stored = await page.evaluate(() => sessionStorage.getItem('nive.change-proof'));

  expect(stored).toBeNull();
  const provider = button(page, 'Synthetic Google account');

  await expect(provider).toBeVisible();

  await page.screenshot({ path: info.outputPath('google-link-390.png'), animations: 'disabled' });

  await provider.click();

  await expect(page.getByRole('heading', { name: 'Revisa tu correo de Google', exact: true })).toBeFocused();

  await page.screenshot({ path: info.outputPath('google-code-390.png'), animations: 'disabled' });

  const providerCode = await readMailCode(`${providerId}@example.test`);

  await page.getByLabel('Código de verificación', { exact: true }).fill(providerCode);

  await button(page, 'Verificar').click();

  await expect(page.getByText('Google está vinculado a tu cuenta.', { exact: true })).toBeVisible();

  await page.goto(surfacePath('vault', '/es/vault/passkeys'));

  const removePasskey = button(page, 'Quita la llave de acceso');

  await removePasskey.click();

  await removePasskey.last().click();

  await expect(button(page, 'Confirmar con llave de acceso')).toBeVisible();

  const title = page.getByRole('heading', { name: 'Confirma que eres tú', exact: true });

  await expect(title).toHaveClass(/workspace-title/);

  await page.screenshot({ path: info.outputPath('passkey-removal-confirm-390.png'), animations: 'disabled' });

  await button(page, 'Cancelar').last().click();

  const googleSettings = '/security/google';

  await page.goto(signInDestination('es', googleSettings, true));

  await button(page, 'Entrar').click();

  await expect(page).toHaveURL(surfacePath('app', '/es/security/google'));

  await button(page, 'Desvincular Google').click();

  await page.screenshot({ path: info.outputPath('google-unlink-warning-390.png'), animations: 'disabled' });

  await button(page, 'Confirmar').click();

  await expect(button(page, 'Confirmar con llave de acceso')).toBeVisible();

  await page.screenshot({ path: info.outputPath('google-unlink-confirm-390.png'), animations: 'disabled' });

  await waitForRequestWindow();

  const unlinked = page.waitForResponse(
    (response) =>
      response.request().method() === 'DELETE' && new URL(response.url()).pathname.startsWith('/api/auth/google/'),
    { timeout: 15_000 },
  );

  await confirmChange(page, { email }, 'es');

  const unlinkResponse = await unlinked;

  expect(unlinkResponse.ok()).toBe(true);

  await expect(button(page, 'Desvincular Google')).toHaveCount(0);
});

for (const reason of ['cancel', 'reload', 'expired', 'another account', 'wrong passkey'] as const) {
  test(`returns to settings after ${reason} in Vault`, area, async ({ page, context, browser, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');
    const email = await startApp(page);
    let attempts: (() => number) | undefined;

    if (reason === 'another account') {
      const other = await browser.newContext({
        baseURL: test.info().project.use.baseURL,
        extraHTTPHeaders: authClientHeaders(),
      });

      try {
        const signedIn = await other.newPage();

        await signup(signedIn);

        const cookies = await other.cookies(surfacePath('vault', '/'));

        await context.addCookies(cookies.filter(({ name }) => name === 'visomi.sid'));
      } finally {
        await other.close();
      }
    } else if (reason === 'expired') {
      await page.route('**/change-proof/vault/launch', async (route) => {
        const pool = await isolatedPool();

        try {
          await pool.query(
            "UPDATE auth_flows SET expires_at = now() WHERE purpose = 'account_change' AND user_id = (SELECT id FROM auth_users WHERE email = $1)",
            [email],
          );
        } finally {
          await pool.end();
        }

        await route.continue();
      });
    } else if (reason === 'wrong passkey') {
      await rejectVaultAssertions(page);
    } else {
      const countAttempts = await rejectVaultPrompts(page, 1);

      attempts = countAttempts;
    }

    await openPasskeyConfirmation(page);

    if (reason === 'reload') {
      await expect.poll(() => attempts?.()).toBe(1);

      await expect(button(page, 'Confirm with a passkey')).toBeEnabled();

      await page.reload();
    }

    if (reason === 'wrong passkey') {
      await expect(page.getByRole('alert')).toContainText('We couldn’t confirm with your passkey');

      await expect(button(page, 'Confirm with a passkey')).toBeEnabled();
    } else if (reason !== 'cancel') {
      await expect(page.getByRole('alert')).toContainText(
        reason === 'another account' ? 'This change belongs to another account' : 'Confirmation expired',
      );
    }

    if (reason === 'reload') {
      expect(attempts?.()).toBe(1);
    } else if (reason === 'cancel') {
      await expect.poll(() => attempts?.()).toBe(1);
    }

    await button(page, 'Go back').click();

    await expect(page).toHaveURL(surfacePath('app', '/en/security/password'));

    await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);

    await expect(button(page, 'Add a password')).toBeEnabled();

    const stored = await page.evaluate(() => sessionStorage.getItem('nive.change-proof'));

    expect(stored).toBeNull();
  });
}

test(
  'a refused automatic prompt leaves a manual button without an error',
  area,
  async ({ page, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');
    const attempts = await rejectVaultPrompts(page, 1);

    await startApp(page, 'es');

    await page.setViewportSize({ width: 320, height: 740 });

    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

    await openPasskeyConfirmation(page, 'es');

    await expect.poll(attempts).toBe(1);

    const passkey = button(page, confirmationCopy('es').passkey);

    await expect(passkey).toBeEnabled();

    await expect(page.getByRole('alert')).toHaveCount(0);

    await expect(page.getByText('Agregar contraseña', { exact: true })).toBeVisible();

    await noOverflow(page);

    await page.screenshot({ path: info.outputPath('vault-confirmation-320.png'), animations: 'disabled' });

    await page.setViewportSize({ width: 390, height: 844 });

    await page.screenshot({ path: info.outputPath('vault-confirmation-390.png'), animations: 'disabled' });

    await passkey.click();

    await expect(page.getByRole('heading', { name: 'Nueva contraseña', exact: true })).toBeFocused();

    expect(attempts()).toBe(2);
  },
);

test('cancelling a manual prompt can be retried on the same Vault page', area, async ({ page, browserName }, info) => {
  // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
  test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');
  const attempts = await rejectVaultPrompts(page, 2);

  await startApp(page, 'es');

  await openPasskeyConfirmation(page, 'es');

  await expect.poll(attempts).toBe(1);

  const passkey = button(page, confirmationCopy('es').passkey);

  await passkey.click();

  await expect(page.getByRole('alert')).toContainText('No pudimos confirmar con tu llave de acceso. Intenta de nuevo.');

  await expect(passkey).toBeEnabled();

  await expect(page).toHaveURL(surfacePath('vault', '/es/vault/change-proof'));

  await page.screenshot({ path: info.outputPath('vault-confirmation-retry-390.png'), animations: 'disabled' });

  await passkey.click();

  await expect(page.getByRole('heading', { name: 'Nueva contraseña', exact: true })).toBeFocused();

  expect(attempts()).toBe(3);
});

test('an exhausted confirmation leaves only the way back', area, async ({ page, browserName }) => {
  // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
  test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

  await startApp(page);

  await rejectVaultAssertions(page);

  await openPasskeyConfirmation(page);

  const passkey = button(page, confirmationCopy('en').passkey);
  const alert = page.getByRole('alert');

  await expect(alert).toContainText('We couldn’t confirm with your passkey');

  for (let attempt = 1; attempt < 5; attempt++) {
    const invalid = page.waitForResponse('**/change-proof/vault/verify');

    await passkey.click();

    const response = await invalid;

    expect(response.status()).toBe(400);

    await expect(alert).toContainText('We couldn’t confirm with your passkey');
  }

  await passkey.click();

  await expect(alert).toContainText('Confirmation expired');

  await expect(passkey).toHaveCount(0);

  await expect(button(page, 'Go back')).toBeEnabled();
});

test(
  'only the originating tab can continue the completed passkey confirmation',
  area,
  async ({ page, context, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

    await startApp(page);

    let returnTo = '';

    await page.route('**/change-proof/vault/verify', async (route) => {
      const response = await route.fetch();
      const result = await response.json();

      returnTo = result.returnTo;

      await route.fulfill({ response });
    });

    await confirmChange(page, { passkey: true });

    await expect(page.getByRole('heading', { name: 'New password', exact: true })).toBeFocused();

    expect(returnTo).toMatch(/#[\w-]{43}$/);

    const other = await context.newPage();

    try {
      await other.goto(returnTo);

      await expect(other.getByRole('alert')).toContainText('Confirmation expired');

      await expect(other.getByLabel('New password', { exact: true })).toHaveCount(0);

      expect(new URL(other.url()).hash).toBe('');

      await expect(page.getByRole('heading', { name: 'New password', exact: true })).toBeFocused();
    } finally {
      await other.close();
    }
  },
);

test('confirms with the current email before sending the new-address code', area, async ({ page }, info) => {
  const email = await signup(page);
  const next = address();

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

  await page.goto(surfacePath('app', '/es/account'));

  await page.route(
    '**/email/change/request',
    (route) => route.fulfill({ status: 503, json: { error: 'mail_unavailable' } }),
    { times: 1 },
  );

  await submitEmailEntry(page, next);

  await expect(button(page, 'Confirmar cambio')).toBeVisible();

  await page.screenshot({ path: info.outputPath('email-confirmation-390.png'), animations: 'disabled' });

  await confirmChange(page, { email }, 'es');

  await expect(page.getByRole('alert')).toContainText('No pudimos enviar el código');

  await expect(page.locator('app-email-entry input')).toHaveValue(next);

  await page.screenshot({ path: info.outputPath('email-delivery-retry-390.png'), animations: 'disabled' });

  await submitEmailEntry(page, next);

  await confirmChange(page, { email }, 'es');

  await expect(page.getByRole('heading', { level: 1, name: 'Revisa tu correo nuevo' })).toBeFocused();

  await expect(page.getByText(next, { exact: false })).toBeVisible();

  await page.screenshot({ path: info.outputPath('new-address-code-390.png'), animations: 'disabled' });

  const destinationCode = await readMailCode(next);

  await page.getByLabel('Código de verificación', { exact: true }).fill(destinationCode);

  await button(page, 'Verificar').click();

  await expect(page.getByRole('status').filter({ hasText: 'Correo actualizado.' })).toBeVisible();
});

test(
  'restores a device request without a query and keeps confirmation after a wrong code',
  area,
  async ({ page, browser, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Chromium supplies a disposable platform authenticator.
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');
    const { email } = await shortSignup(page, 'passkey', 'es', false);
    const requesterContext = await browser.newContext({ extraHTTPHeaders: authClientHeaders() });
    const requester = await requesterContext.newPage();

    try {
      await requester.goto(surfacePath('auth', '/es/auth/device-approval'));

      await submitEmailEntry(requester, email);

      const request = requester.locator('a[target="_blank"]');

      await expect(request).toBeVisible();

      const requestLink = await request.getAttribute('href');
      const review = new URL(requestLink!);
      const code = await requester.locator('p.font-mono').innerText();
      const reviewPath = review.pathname.replace(/^\/(?:en|es)/, '') + review.search;

      await page.goto(signInDestination('es', reviewPath, true));

      await button(page, 'Entrar').click();

      await expect(page).toHaveURL(
        (url) => url.pathname === '/es/security/devices/review' && url.search === review.search,
      );

      await button(page, 'Aprobar solicitud').click();

      await expect(button(page, 'Confirmar con llave de acceso')).toBeEnabled();

      await page.screenshot({ path: info.outputPath('device-confirm-390.png'), animations: 'disabled' });

      await confirmChange(page, { passkey: true }, 'es');

      await expect(page).toHaveURL(surfacePath('app', '/es/security/devices/review'));

      const heading = page.getByRole('heading', { name: 'Escribe el código del otro dispositivo' });

      await expect(heading).toBeFocused();

      await expect(heading).toHaveCSS('outline-style', 'none');

      await page.screenshot({ path: info.outputPath('device-code-390.png'), animations: 'disabled' });

      const field = page.getByLabel('Código de vinculación', { exact: true });

      await field.fill(code === '000000' ? '000001' : '000000');

      await button(page, 'Aprobar solicitud').click();

      await expect(page.getByRole('alert')).toBeVisible();

      await expect(heading).toBeVisible();

      await field.fill(code);

      await button(page, 'Aprobar solicitud').click();

      await expect(page.getByRole('status').filter({ hasText: 'Aprobaste la solicitud.' })).toBeVisible();
    } finally {
      await requesterContext.close();
    }
  },
);

test('sets up, replaces and removes an authenticator after confirming', area, async ({ page }, info) => {
  const email = await signup(page);

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

  await page.goto(surfacePath('app', '/es/security/totp'));

  await button(page, 'Configurar app autenticadora').click();

  await expect(button(page, 'Confirmar cambio')).toBeVisible();

  await page.screenshot({ path: info.outputPath('authenticator-setup-confirm-390.png'), animations: 'disabled' });

  await confirmChange(page, { email }, 'es');

  const manualKey = page.locator('app-manage-totp code');
  const qr = page.locator('app-totp-qr');
  const backupCodes = page.locator('app-backup-display li');

  await expect(manualKey).not.toBeEmpty();

  await expect(qr.locator('canvas')).toBeVisible();

  await page.screenshot({
    path: info.outputPath('authenticator-qr-390.png'),
    animations: 'disabled',
    mask: [qr, manualKey],
    maskColor: '#a1a1aa',
  });

  const secret = await manualKey.innerText();

  const setupCode = await generate({ secret });

  await page.getByLabel('Código de verificación', { exact: true }).fill(setupCode);

  await button(page, 'Verificar').click();

  await expect(backupCodes).toHaveCount(10);

  await page.screenshot({
    path: info.outputPath('authenticator-backup-codes-390.png'),
    animations: 'disabled',
    mask: [backupCodes],
    maskColor: '#a1a1aa',
  });

  await page.goto(surfacePath('app', '/es/security/recovery-codes'));

  await button(page, 'Reemplazar códigos de respaldo').click();

  await button(page, 'Confirmar').click();

  const wait = page.getByText('Vuelve a entrar 24 horas después de configurar tu app para usarla aquí.');

  await expect(wait).toBeVisible();

  await page.screenshot({ path: info.outputPath('authenticator-recent-390.png'), animations: 'disabled' });

  await page.goto(surfacePath('app', '/es/security/totp'));

  await button(page, 'Reemplazar app autenticadora').click();

  await expect(button(page, 'Confirmar cambio')).toBeVisible();

  await expect(page.getByText('Reemplazar app autenticadora', { exact: true })).toBeVisible();

  await page.screenshot({ path: info.outputPath('authenticator-replacement-confirm-390.png'), animations: 'disabled' });

  await confirmChange(page, { email }, 'es');

  await expect(page.getByRole('heading', { name: 'Reemplazar app autenticadora' })).toBeFocused();

  await expect(manualKey).not.toBeEmpty();

  await page.screenshot({
    path: info.outputPath('authenticator-replacement-qr-390.png'),
    animations: 'disabled',
    mask: [qr, manualKey],
    maskColor: '#a1a1aa',
  });

  const replacement = await manualKey.innerText();

  expect(replacement === secret).toBe(false);

  const replacementCode = await generate({ secret: replacement });

  await page.getByLabel('Código de verificación', { exact: true }).fill(replacementCode);

  await button(page, 'Verificar').click();

  await expect(backupCodes).toHaveCount(10);

  await page.goto(surfacePath('app', '/es/security/totp'));

  await button(page, 'Desactivar app autenticadora').click();

  await page.screenshot({ path: info.outputPath('authenticator-removal-warning-390.png'), animations: 'disabled' });

  await button(page, 'Confirmar').click();

  await expect(button(page, 'Confirmar cambio')).toBeVisible();

  await page.screenshot({ path: info.outputPath('authenticator-removal-confirm-390.png'), animations: 'disabled' });

  await confirmChange(page, { email }, 'es');

  await expect(button(page, 'Configurar app autenticadora')).toBeEnabled();
});
