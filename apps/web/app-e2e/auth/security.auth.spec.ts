import { generate } from 'otplib';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  authClientHeaders,
  expect,
  expectOneTimeCode,
  test,
  address,
  signup,
  logout,
  passwordStart,
  password,
  expireAuthentication,
  surfacePath,
} from './support/fixtures';

test(
  'cancels reauthentication back to the exact device review',
  { tag: ['@devices', '@session'] },
  async ({ page }) => {
    await signup(page);

    const requestId = '11111111-1111-4111-8111-111111111111';
    const destination = `/security/devices/review?requestId=${requestId}`;

    await page.route('**/api/auth/device-approval/review', (route) =>
      route.fulfill({ json: { requestId, status: 'pending', expiresAt: '2099-01-01T00:00:00.000Z' } }),
    );

    await page.goto(surfacePath('auth', `/en/auth/reauthenticate?returnTo=${encodeURIComponent(destination)}`));

    const cancel = page.getByRole('link', { name: 'Cancel', exact: true });

    const reviewUrl = surfacePath('app', `/en${destination}`);

    await expect(cancel).toHaveAttribute('href', reviewUrl);

    // Loading the sign-in methods changes the layout above Cancel.
    await expect(page.getByLabel('Current password', { exact: true })).toBeEditable();

    await cancel.click();

    await expect(page).toHaveURL(reviewUrl);

    const pairing = page.getByLabel('Pairing code', { exact: true });

    await expectOneTimeCode(pairing);
  },
);

test(
  'sets up TOTP locally and signs in with a replacement backup code',
  { tag: ['@totp', '@recovery-codes'] },
  async ({ page, context }) => {
    const email = await signup(page);

    await page.goto(surfacePath('app', '/en/security/totp'));

    await page.getByRole('button', { name: 'Set up authenticator', exact: true }).click();

    const manualKey = page.locator('app-manage-totp code');

    await expect(manualKey).not.toBeEmpty();

    const secret = await manualKey.innerText();

    await expect(page.locator('app-totp-qr canvas')).toHaveJSProperty('width', 240);

    const code = await generate({ secret });

    const setupCode = page.getByLabel('Verification code', { exact: true });

    await expectOneTimeCode(setupCode);

    await setupCode.fill(code);

    await page.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(page.locator('app-backup-display li')).toHaveCount(10);

    const html = await context.request.get('/en/security/totp');
    const result7 = await html.text();

    expect(result7).not.toContain(secret);
    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));

    expect(storage).not.toContain(secret);

    await page.goto(surfacePath('app', '/en/security/recovery-codes'));

    await page.getByRole('button', { name: 'Replace backup codes', exact: true }).click();

    await page.getByRole('button', { name: 'Confirm', exact: true }).click();

    await expect(page.locator('app-backup-display li')).toHaveCount(10);

    const backup = await page.locator('app-backup-display li').first().innerText();

    await logout(page);

    await passwordStart(page, email);

    const verification = page.getByLabel('Verification code', { exact: true });

    await expectOneTimeCode(verification);

    await verification.fill('001');

    const useBackup = page.getByRole('button', { name: 'Use a backup code', exact: true });

    await useBackup.click();

    await expect(verification).toHaveValue('');

    await expectOneTimeCode(verification, 'text');

    await verification.fill(backup);

    await page.getByRole('button', { name: 'Use authenticator app', exact: true }).click();

    await expect(verification).toHaveValue('');

    await expectOneTimeCode(verification);

    await useBackup.click();

    await expectOneTimeCode(verification, 'text');

    await verification.fill(backup);

    await expect(verification).toHaveValue(backup);

    await page.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(page.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();
  },
);

test(
  'confirms identity on the auth host before saving a password on the app host',
  { tag: '@pwd-auth' },
  async ({ page }) => {
    const email = await signup(page);

    await expireAuthentication(email);

    await page.goto(surfacePath('app', '/en/security/password'));

    let mutations = 0;

    page.on('request', (request) => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/auth/password/change') {
        mutations++;
      }
    });

    const replacement = 'Do not retain this synthetic password!';

    await page.getByLabel('New password', { exact: true }).fill(replacement);

    await page.getByRole('button', { name: 'Save password', exact: true }).click();

    const heading = page.getByRole('heading', { name: 'Confirm your identity', exact: true });

    await expect(heading).toBeVisible();

    await expect(heading).toBeFocused();

    await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);

    await page.getByRole('link', { name: 'Confirm it’s you', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('auth', '/en/auth/reauthenticate?returnTo=%2Fsecurity%2Fpassword'));

    await page.getByLabel('Current password', { exact: true }).fill(password);

    await page.getByRole('button', { name: 'Continue', exact: true }).click();

    await expect(page.getByLabel('Verification code', { exact: true })).toBeVisible();

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await page.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('app', '/en/security/password'));

    await expect(page.getByLabel('New password', { exact: true })).toBeEmpty();

    await page.getByLabel('New password', { exact: true }).fill(replacement);

    await page.getByRole('button', { name: 'Save password', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Password saved', exact: true })).toBeFocused();

    await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);

    await page.getByRole('link', { name: 'Back to security', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('app', '/en/security'));

    expect(mutations).toBe(2);
  },
);

test(
  'changes email and revokes another session from the security pages',
  { tag: ['@otp', '@session'] },
  async ({ page, browser }) => {
    await signup(page);

    const replacement = address();

    await page.goto(surfacePath('app', '/en/account'));

    await page.getByLabel('Email address', { exact: true }).fill(replacement);

    await page.getByRole('button', { name: 'Change email', exact: true }).click();

    await expect(page.getByLabel('Verification code', { exact: true })).toBeVisible();

    const code = await readMailCode(replacement);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await page.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(page.getByText('Email updated.', { exact: true })).toBeVisible();

    const otherContext = await browser.newContext({
      extraHTTPHeaders: authClientHeaders(),
      baseURL: test.info().project.use.baseURL,
    });
    const other = await otherContext.newPage();
    let subscribed = false;
    let disconnected = false;

    other.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname === '/socket.io/') {
        socket.on('framereceived', ({ payload }) => {
          if (!(typeof payload === 'string')) {
            return;
          }

          subscribed ||= payload.startsWith('40/session,{');
          disconnected ||= payload === '41/session,';
        });
      }
    });

    try {
      await passwordStart(other, replacement);

      const factor = await readMailCode(replacement);

      await other.getByLabel('Verification code', { exact: true }).fill(factor);

      await expect(other.getByRole('heading', { name: /^(Your plan|Create your vault|Create a PIN)$/ })).toBeVisible();

      await expect.poll(() => subscribed).toBe(true);

      await page.goto(surfacePath('app', '/en/security/sessions'));

      await expect(page.getByRole('heading', { name: 'Other session', exact: true })).toBeVisible();

      await page.getByRole('button', { name: 'End other sessions', exact: true }).click();

      await page.getByRole('button', { name: 'Confirm', exact: true }).click();

      await expect(page.getByRole('heading', { name: 'Other session', exact: true })).toHaveCount(0);

      await expect.poll(() => disconnected).toBe(true);

      await other.reload();

      await expect(other.getByRole('heading', { name: 'Sign in to Nive', exact: true })).toBeVisible();
    } finally {
      await otherContext.close();
    }
  },
);

test(
  'filters return targets before redirecting to sign-in and reauthentication',
  { tag: ['@session', '@sign-in'] },
  async ({ page }) => {
    await page.goto(surfacePath('app', '/en/account?code=synthetic-proof'));

    await expect(page).toHaveURL(
      (url) => url.hostname === 'vault.nive.localhost' && url.pathname === '/en/passkey/sign-in',
    );

    await signup(page);

    await page.route('**/api/auth/email/change/request', (route) =>
      route.fulfill({ status: 403, json: { error: 'reauthentication_required' } }),
    );

    await page.goto(surfacePath('app', '/en/account?code=synthetic-proof'), { waitUntil: 'commit' });

    // The unsafe target is dropped. Home then sends an account without a vault to Welcome.
    await expect(page).toHaveURL(surfacePath('vault', '/en/welcome'));

    await page.goto(surfacePath('app', '/en/account'));

    await page.getByLabel('Email address', { exact: true }).fill(address());

    await page.getByRole('button', { name: 'Change email', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('auth', '/en/auth/reauthenticate?returnTo=%2Faccount'));

    await expect(page.getByRole('link', { name: 'Cancel', exact: true })).toHaveAttribute(
      'href',
      surfacePath('app', '/en/account'),
    );
  },
);
