import { readMailCode } from '@visomi-stack/dev-testing';

import {
  expectCenteredCard,
  expectLedgerAccount,
  publishLedgerAccount,
  setupPersonalVault,
  signupWithUnavailableBackup,
} from './support/ledger';
import {
  authClientHeaders,
  saveRecoveryWords,
  expect,
  logout,
  openVaultSecurity,
  password,
  signup,
  test,
  vaultUnlockUrl,
} from './support/fixtures';

test(
  'offers setup first and shows vault privacy after setup in both languages',
  { tag: ['@vault-setup', '@i18n'] },
  async ({ page }) => {
    await signup(page);

    const copies = [
      ['/en/vault', 'Set up my vault', 'Vault privacy', 'Your data is encrypted on your device.'],
      ['/es/vault', 'Configurar mi bóveda', 'Privacidad de la bóveda', 'Tus datos se cifran en tu dispositivo.'],
    ];

    for (const [path, setup, summary] of copies) {
      await page.goto(path);

      await expect(page.getByRole('button', { name: setup, exact: true })).toBeEnabled();

      await expect(page.getByText(summary, { exact: true })).toHaveCount(0);
    }

    await page.goto('/en/personal');

    await setupPersonalVault(page, 'pin');

    for (const [path, , summary, copy] of copies) {
      await page.goto(path);

      const disclosure = page.locator('details').filter({ has: page.getByText(summary, { exact: true }) });

      await disclosure.locator(':scope > summary').click();

      await expect(disclosure).toHaveJSProperty('open', true);

      await expect(disclosure.getByText(copy, { exact: true })).toBeVisible();
    }
  },
);

test(
  'opens the Vault navigation item without offering a separate vault when the API is unavailable',
  { tag: '@vault-setup' },
  async ({ page }) => {
    await page.route('**/api/vault/policy', (route) => route.fulfill({ status: 404 }));

    await page.goto('/en/vault');

    await expect(page).toHaveURL(/\/auth\/sign-in/);

    await signupWithUnavailableBackup(page);

    const primary = page.getByRole('navigation', { name: 'Primary navigation', exact: true });

    await expect(primary.getByRole('link')).toHaveText(['Home', 'Personal', 'Household', 'Menu']);

    const security = await openVaultSecurity(page);

    await security.getByRole('link', { name: 'Vaults and backups' }).click();

    await expect(page).toHaveURL(/\/vault$/);

    await expect(page.getByRole('heading', { name: 'Vault', level: 1 })).toBeVisible();

    await expect(page.getByRole('status').filter({ hasText: 'Data backups are unavailable right now.' })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Set up my vault', exact: true })).toHaveCount(0);

    await expect(page.getByRole('heading', { name: 'Local-only sample', exact: true })).toHaveCount(0);

    await expect(page.locator('app-pin-input')).toHaveCount(0);
  },
);

test(
  'shows an unavailable backup state in Spanish without enabling another storage mode',
  { tag: ['@vault-setup', '@backup'] },
  async ({ page }) => {
    await page.route('**/api/vault/policy', async (route) => {
      const response = await route.fetch();
      const profile = await response.json();

      delete profile.objectBackups;

      await route.fulfill({ response, json: profile });
    });

    await signupWithUnavailableBackup(page);

    await page.goto('/es/vault');

    const heading = page.getByRole('heading', { level: 1, name: /bóveda|vault/i });

    await expect(heading).toBeVisible();

    await expect(
      page.getByRole('status').filter({ hasText: 'Por ahora no podemos respaldar tus datos.' }),
    ).toBeVisible();

    await expect(page.getByRole('button', { name: 'Configurar mi bóveda', exact: true })).toHaveCount(0);

    await expect(page.locator('app-pin-input')).toHaveCount(0);
  },
);

test(
  'sets up one synchronized Vault with an explicitly chosen PIN and reopens its ledger',
  { tag: '@sync' },
  async ({ page }, info) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    test.slow();
    const email = await signup(page);

    await page.goto('/en/vault');

    const setup = page.getByRole('button', { name: 'Set up my vault', exact: true });
    const pinOption = page.getByRole('button', { name: 'Use a PIN', exact: true });
    const pin = page.getByLabel('Your PIN', { exact: true });
    const confirmation = page.getByLabel('Repeat your PIN', { exact: true });
    const unlock = page.getByRole('button', { name: 'Unlock with PIN', exact: true });
    const note = 'SYNTHETIC_NOTE_IN_THE_SYNCED_VAULT';

    await expect(setup).toHaveCount(1);

    await expect(page.getByRole('heading', { name: 'Local-only sample', exact: true })).toHaveCount(0);

    await expect(page.locator('app-pin-input')).toHaveCount(0);

    await setup.click();

    await expect(pinOption).toBeVisible();

    await expect(page.getByText('Passkey unlock is unavailable here.', { exact: true })).toBeVisible();

    await expect(page.locator('#vault-pin-warning')).toHaveCount(0);

    await expect(page.locator('app-pin-input')).toHaveCount(0);

    await pinOption.click();

    await expect(pin).toBeFocused();

    await expect(page.getByRole('heading', { name: 'Set up a PIN', exact: true })).toBeVisible();

    await expect(page.getByText('Passkey unlock is unavailable here.', { exact: true })).toHaveCount(0);

    await expect(page.locator('#vault-pin-warning')).toBeVisible();

    await expect(page.getByRole('button', { name: 'Use a passkey instead', exact: true })).toHaveCount(0);

    await pin.fill('048261');

    await confirmation.fill('048261');

    await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

    await saveRecoveryWords(page);

    await publishLedgerAccount(page, note);

    await expect(page.getByRole('button', { name: /save encrypted|upload encrypted/i })).toHaveCount(0);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    const workspace = page.url();

    await page.setViewportSize({ width: 390, height: 844 });

    await page.reload();

    await expect(page).toHaveURL(vaultUnlockUrl(workspace));

    const locked = page.getByRole('region', { name: 'Unlock your vault', exact: true });

    await expectCenteredCard(locked);

    await expect(page.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);

    await expect(page.getByText('You’re signed in. Unlock this vault to open your note.')).toHaveCount(0);

    await expect(locked.getByRole('button', { name: 'Use a passkey', exact: true })).toHaveCount(0);

    await expect(unlock).toHaveCount(0);

    await expect(locked.getByText('Use your PIN to view your data.', { exact: true })).toBeVisible();

    const pinWidget = locked.locator('app-pin-input');
    const pinWidth = await pinWidget.boundingBox();
    const fieldWidth = await locked.locator('app-field').boundingBox();

    expect(pinWidth?.width).toBeCloseTo(fieldWidth!.width);

    await expect(pinWidget.locator('.slot')).toHaveCount(6);

    await pin.focus();

    await expect(pin).toBeFocused();

    await page.screenshot({ path: info.outputPath('vault-pin-locked-mobile.png'), animations: 'disabled' });

    await expect(confirmation).toHaveCount(0);

    await expect(page.getByText(note, { exact: true })).toHaveCount(0);

    await pin.fill('048260');

    const wrongPin = locked.locator('#vault-pin-error');

    await expect(wrongPin).toHaveText('This PIN didn’t unlock your vault. Check it and try again.', {
      timeout: 20_000,
    });

    await expect(wrongPin).toBeVisible();

    await expect(pin).toHaveAttribute('aria-describedby', /\bvault-pin-error\b/);

    await expect(pin).toHaveAttribute('aria-invalid', 'true');

    await expect(page.getByText(note, { exact: true })).toHaveCount(0);

    await expect(pin).toHaveValue('');

    await expect(pin).toBeFocused();

    await pin.fill('048261');

    await expectLedgerAccount(page, note);

    await page.setViewportSize({ width: 1280, height: 900 });

    const primary = page.locator('app-sidebar').getByRole('navigation', { name: 'Primary navigation' });

    await primary.getByRole('link', { name: 'Home', exact: true }).click();

    await primary.getByRole('link', { name: 'Menu', exact: true }).click();

    await page.getByRole('main').getByRole('link', { name: 'Security', exact: true }).click();

    await page.getByRole('link', { name: 'Vaults and backups', exact: true }).click();

    await page.getByRole('button', { name: /Unlock your vault/ }).click();

    await expect(page).toHaveURL(workspace);

    await expect(setup).toHaveCount(0);

    // The next sign-in represents a new visit by this synthetic user.
    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await logout(page);

    await page.goto(workspace);

    await page.getByRole('link', { name: 'Sign in with a password', exact: true }).click();

    await page.getByLabel('Email address', { exact: true }).fill(email);

    await page.getByLabel('Password', { exact: true }).fill(password);

    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Confirm your sign-in', exact: true })).toBeVisible();

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await expect(page).toHaveURL(vaultUnlockUrl(workspace));

    await expect(pin).toBeVisible();

    await page.goto('/en/db-example/cloud');

    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();

    await expect(page.getByLabel('Your PIN', { exact: true })).toHaveCount(0);
  },
);
