import { generate } from 'otplib';
import { readMailCode } from '@visomi-stack/dev-testing';

import { confirmChange } from './support/change-confirmation';
import {
  authClientHeaders,
  expect,
  expectOneTimeCode,
  test,
  address,
  signup,
  logout,
  passwordStart,
  isolatedPool,
  expireAuthentication,
  requestRecoveryCode,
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

    await page.getByRole('button', { name: 'Deny request', exact: true }).click();

    const pairing = page.getByLabel('Pairing code', { exact: true });

    await expectOneTimeCode(pairing);
  },
);

test(
  'sets up TOTP locally and signs in with a replacement backup code',
  { tag: ['@totp', '@recovery-codes'] },
  async ({ page, context }, info) => {
    const email = await signup(page);

    await page.goto(surfacePath('app', '/en/security/totp'));

    await page.getByRole('button', { name: 'Set up authenticator', exact: true }).click();

    await confirmChange(page, { email });

    const manualKey = page.locator('app-manage-totp code');

    await expect(manualKey).not.toBeEmpty();

    const secret = await manualKey.innerText();

    await expect(page.locator('app-totp-qr canvas')).toHaveJSProperty('width', 240);

    const setupCode = page.getByLabel('Verification code', { exact: true });

    await expectOneTimeCode(setupCode);

    // The previous code keeps the current one unused, but it expires at the next 30-second step.
    await expect.poll(() => 30_000 - (Date.now() % 30_000), { timeout: 10_000 }).toBeGreaterThan(5_000);

    const code = await generate({ secret, epoch: Math.floor(Date.now() / 1000) - 30 });

    await setupCode.fill(code);

    await page.getByRole('button', { name: 'Verify', exact: true }).click();

    await expect(page.locator('app-backup-display li')).toHaveCount(10);

    const html = await context.request.get('/en/security/totp');
    const result7 = await html.text();

    expect(result7).not.toContain(secret);
    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));

    expect(storage).not.toContain(secret);

    const pool = await isolatedPool();

    try {
      await pool.query(
        "UPDATE auth_totp_enrollments SET activated_at = now() - interval '25 hours' WHERE user_id = (SELECT id FROM auth_users WHERE email = $1)",
        [email],
      );
    } finally {
      await pool.end();
    }

    // Sign in again with one of the displayed backup codes so the next app code is unused.
    const setupBackup = await page.locator('app-backup-display li').first().innerText();

    await logout(page);

    await passwordStart(page, email);

    await page.getByRole('button', { name: 'Use a backup code', exact: true }).click();

    await expect(page.getByRole('button', { name: 'Use authenticator app', exact: true })).toBeVisible();

    const backupEntry = page.getByLabel('Verification code', { exact: true });

    await expectOneTimeCode(backupEntry, 'text');

    await backupEntry.fill(setupBackup);

    await expect(backupEntry).toHaveValue(setupBackup);

    await page.getByRole('button', { name: 'Verify', exact: true }).press('Enter');

    await expect(page).toHaveURL(/\/welcome/);

    await page.setViewportSize({ width: 390, height: 844 });

    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });

    for (const flow of ['reset', 'recovery'] as const) {
      await requestRecoveryCode(page, email, flow, 'es');

      await expect(page.locator(`#${flow}-factor-kind`)).toHaveValue('totp');

      await page.screenshot({
        path: info.outputPath(`${flow}-signed-in-authenticator-390.png`),
        animations: 'disabled',
      });
    }

    await page.goto(surfacePath('app', '/es/security/recovery-codes'));

    await page.getByRole('button', { name: 'Reemplazar códigos de respaldo', exact: true }).click();

    await page.getByRole('button', { name: 'Confirmar', exact: true }).click();

    await expect(page.getByRole('button', { name: 'Confirmar cambio', exact: true })).toBeVisible();

    await page.screenshot({ path: info.outputPath('backup-code-replacement-confirm-390.png'), animations: 'disabled' });

    await confirmChange(page, { secret }, 'es');

    const replacementCodes = page.locator('app-backup-display li');

    await expect(replacementCodes).toHaveCount(10);

    await page.screenshot({
      path: info.outputPath('backup-code-replacement-result-390.png'),
      animations: 'disabled',
      mask: [replacementCodes],
      maskColor: '#a1a1aa',
    });

    const backup = await replacementCodes.first().innerText();

    await logout(page, 'es');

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

test('confirms once before saving a password on the app host', { tag: '@pwd-auth' }, async ({ page }) => {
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

  await page.getByRole('button', { name: 'Change password', exact: true }).click();

  const heading = page.getByRole('heading', { name: 'Confirm it’s you', exact: true });

  await expect(heading).toBeFocused();

  await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);

  expect(mutations).toBe(0);

  await confirmChange(page, { email });

  await expect(page).toHaveURL(surfacePath('app', '/en/security/password'));

  await expect(page.getByLabel('New password', { exact: true })).toBeEmpty();

  await page.getByLabel('New password', { exact: true }).fill(replacement);

  await page.getByRole('button', { name: 'Save password', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Password saved', exact: true })).toBeFocused();

  await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0);

  await page.getByRole('link', { name: 'Back to security', exact: true }).click();

  await expect(page).toHaveURL(surfacePath('app', '/en/security'));

  expect(mutations).toBe(1);
});

test(
  'changes email and revokes another session from the security pages',
  { tag: ['@otp', '@session'] },
  async ({ page, browser }) => {
    const email = await signup(page);

    const replacement = address();

    await page.goto(surfacePath('app', '/en/account'));

    await page.getByLabel('Email address', { exact: true }).fill(replacement);

    await page.getByRole('button', { name: 'Change email', exact: true }).click();

    await confirmChange(page, { email });

    await expect(page.getByRole('heading', { name: 'Check your new email', exact: true })).toBeFocused();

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

    await page.goto(surfacePath('app', '/en/account?code=synthetic-proof'), { waitUntil: 'commit' });

    // The unsafe target is dropped. Home then sends an account without a vault to Welcome.
    await expect(page).toHaveURL(surfacePath('vault', '/en/welcome'));

    await page.goto(surfacePath('app', '/en/security/sessions'));

    await page.route('**/api/auth/sessions/revoke-others', (route) =>
      route.fulfill({ status: 403, json: { error: 'reauthentication_required' } }),
    );

    await page.getByRole('button', { name: 'End other sessions', exact: true }).click();

    await page.getByRole('button', { name: 'Confirm', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('auth', '/en/auth/reauthenticate?returnTo=%2Fsecurity%2Fsessions'));

    await expect(page.getByRole('link', { name: 'Cancel', exact: true })).toHaveAttribute(
      'href',
      surfacePath('app', '/en/security/sessions'),
    );
  },
);
