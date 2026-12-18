import type { Locator, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectLedgerAccount, openPersonal, publishLedgerAccount, signupWithUnavailableBackup } from './support/ledger';
import {
  authClientHeaders,
  saveRecoveryKey,
  expect,
  expireSession,
  logout,
  observeBrowserActivities,
  passkeySignup,
  password,
  signup,
  test,
  vaultUnlockUrl,
  virtualPasskey,
} from './support/fixtures';

async function legacyPasskeySignup(page: Page) {
  // Recreate the registration options shipped in 463ab0b on a PRF-capable authenticator.
  await page.route('**/api/auth/passkeys/registration/options', async (route) => {
    const response = await route.fetch();
    const registration: { options: { extensions?: { prf?: unknown } } } = await response.json();

    delete registration.options.extensions?.prf;

    await route.fulfill({ response, json: registration });
  });

  return passkeySignup(page);
}

async function expectCenteredCard(card: Locator): Promise<void> {
  await expect(card).toBeVisible();

  const offset = await card.evaluate((element) => {
    const cardBounds = element.getBoundingClientRect();
    const container = element.parentElement!.getBoundingClientRect();

    return Math.abs(cardBounds.left + cardBounds.width / 2 - (container.left + container.width / 2));
  });

  expect(offset).toBeLessThanOrEqual(1);
}

test(
  'opens the Vault navigation item without offering a separate vault when the API is unavailable',
  { tag: '@vault-setup' },
  async ({ page }) => {
    await page.route('**/api/vault/policy', (route) => route.fulfill({ status: 404 }));

    await page.goto('/app/en/vault');

    await expect(page).toHaveURL(/\/auth\/sign-in/);

    await signupWithUnavailableBackup(page);

    const primary = page.locator('app-sidebar').getByRole('navigation', { name: 'Primary navigation' });

    await expect(primary.getByRole('link').last()).toHaveText('Vault');

    await expect(primary.getByRole('link')).toHaveText(['Home', 'Personal finances', 'Household', 'Vault']);

    await primary.getByRole('link', { name: 'Vault', exact: true }).click();

    await expect(page).toHaveURL(/\/vault$/);

    await expect(page.getByRole('heading', { name: 'Vault', level: 1 })).toBeVisible();

    await expect(
      page.getByRole('status').filter({ hasText: 'The Vault backup service is unavailable right now.' }),
    ).toBeVisible();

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

    await page.goto('/app/es/vault');

    const heading = page.getByRole('heading', { level: 1, name: /bóveda|vault/i });

    await expect(heading).toBeVisible();

    await expect(
      page.getByRole('status').filter({ hasText: 'Por ahora no se pueden guardar respaldos de la bóveda.' }),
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

    await page.goto('/app/en/vault');

    const setup = page.getByRole('button', { name: 'Set up my vault', exact: true });
    const pinOption = page.getByRole('button', { name: 'Use a PIN on this device', exact: true });
    const pin = page.getByLabel('Local unlock PIN', { exact: true });
    const confirmation = page.getByLabel('Confirm your new PIN', { exact: true });
    const unlock = page.getByRole('button', { name: 'Open with PIN', exact: true });
    const note = 'SYNTHETIC_NOTE_IN_THE_SYNCED_VAULT';

    await expect(setup).toHaveCount(1);

    await expect(page.getByRole('heading', { name: 'Local-only sample', exact: true })).toHaveCount(0);

    await expect(page.locator('app-pin-input')).toHaveCount(0);

    await setup.click();

    await expect(pinOption).toBeVisible();

    await expect(page.getByText('Passkey unlock is unavailable here.', { exact: true })).toBeVisible();

    await expect(page.locator('#vault-pin-warning')).toBeVisible();

    await expect(page.locator('app-pin-input')).toHaveCount(0);

    await pinOption.click();

    await expect(pin).toBeFocused();

    await expect(page.getByRole('heading', { name: 'Set up a PIN', exact: true })).toBeVisible();

    await expect(page.getByText('Passkey unlock is unavailable here.', { exact: true })).toBeVisible();

    await expect(page.getByRole('button', { name: 'Use a passkey instead', exact: true })).toHaveCount(0);

    await pin.fill('048261');

    await confirmation.fill('048261');

    await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();

    await saveRecoveryKey(page);

    await publishLedgerAccount(page, note);

    await expect(page.getByRole('button', { name: /save encrypted|upload encrypted/i })).toHaveCount(0);

    await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Vault synced');

    const workspace = page.url();

    await page.setViewportSize({ width: 390, height: 844 });

    await page.reload();

    await expect(page).toHaveURL(vaultUnlockUrl(workspace));

    const locked = page.getByRole('region', { name: 'Open your vault', exact: true });

    await expectCenteredCard(locked);

    await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();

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

    await expect(page.getByRole('status').filter({ hasText: /PIN|encrypted data/i })).toBeVisible();

    await expect(page.getByText(note, { exact: true })).toHaveCount(0);

    await expect(pin).toHaveValue('');

    await expect(pin).toBeFocused();

    await pin.fill('048261');

    await expectLedgerAccount(page, note);

    await page.setViewportSize({ width: 1280, height: 900 });

    const primary = page.locator('app-sidebar').getByRole('navigation', { name: 'Primary navigation' });

    await primary.getByRole('link', { name: 'Home', exact: true }).click();

    await primary.getByRole('link', { name: 'Vault', exact: true }).click();

    await page.getByRole('button', { name: /Open your vault/ }).click();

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

    await page.goto('/app/en/db-example/cloud');

    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();

    await expect(page.getByLabel('Local unlock PIN', { exact: true })).toHaveCount(0);
  },
);

test.describe('Vault passkey setup in Chromium', () => {
  // eslint-disable-next-line playwright/no-skipped-test
  test.skip(({ browserName }) => browserName !== 'chromium', 'Requires a Chromium virtual authenticator');

  test(
    'resumes the same setup after cancellation and a bootstrap failure, then lists the empty vault',
    { tag: '@vault-setup' },
    async ({ page }) => {
      test.slow();
      const { credentialIds } = await virtualPasskey(page);

      await passkeySignup(page);

      const registered = await credentialIds();
      const directory = '/app/en/vault';
      const resume = page.getByRole('button', { name: 'Continue vault setup', exact: true });
      const open = page.getByRole('button', { name: /^Open your vault/ });
      const passkey = page.getByRole('button', { name: 'Set up with a passkey', exact: true });
      const personal = openPersonal(page);

      await page.goto(directory);

      await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

      await expect(passkey).toBeVisible();

      const workspace = page.url();

      await page.evaluate(() => {
        Object.defineProperty(navigator.credentials, 'get', {
          value: async () => {
            throw new DOMException('Synthetic user cancellation', 'NotAllowedError');
          },
        });
      });

      await passkey.click();

      await expect(page.getByRole('status').filter({ hasText: 'You canceled the request.' })).toBeVisible();

      await page.goto(directory);

      await expect(resume).toBeVisible();

      await expect(open).toHaveCount(0);

      // Keep the deliberately repeated setup visits within the gateway's per-address budget.
      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await resume.click();

      await expect(page).toHaveURL(workspace);

      await page.route(
        '**/devices/bootstrap',
        (route) => route.fulfill({ status: 503, json: { error: 'persistence_unavailable' } }),
        { times: 1 },
      );

      await passkey.click();

      await saveRecoveryKey(page);

      await expect(
        page.getByRole('status').filter({ hasText: 'Private storage is unavailable on this device.' }),
      ).toBeVisible();

      await expect(personal).toHaveCount(0);

      await expect(page.getByRole('heading', { name: 'Open your vault', exact: true })).toHaveCount(0);

      await page.reload();

      await expect(passkey).toBeEnabled();

      await page.goto(directory);

      await expect(resume).toBeVisible();

      await expect(open).toHaveCount(0);

      await resume.click();

      await expect(page).toHaveURL(workspace);

      await page.route(
        '**/devices/bootstrap',
        async (route) => {
          const committed = await route.fetch();

          expect(committed.ok()).toBe(true);

          await route.abort('failed');
        },
        { times: 1 },
      );

      await passkey.click();

      await saveRecoveryKey(page);

      await expect(page.getByRole('heading', { name: 'Open your vault', exact: true })).toBeVisible();

      const afterSetup = await credentialIds();

      expect(afterSetup).toEqual(registered);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await page.goto(directory);

      await expect(page.getByRole('heading', { name: 'Your vaults', exact: true })).toBeVisible();

      await expect(open).toHaveCount(1);

      await expect(resume).toHaveCount(0);

      await open.click();

      await expect(page).toHaveURL(vaultUnlockUrl(workspace));

      await expect(page.getByRole('heading', { name: 'Open your vault', exact: true })).toBeVisible();

      const [firstPull] = await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/sync/pull')),
        page.getByRole('button', { name: 'Use a passkey', exact: true }).click(),
      ]);

      expect(firstPull.status()).toBe(200);

      await personal.click();

      await expect(page.getByText('Add an account to get started.')).toBeVisible();
    },
  );

  test(
    'hard reload keeps an unconfigured Vault in the verified passkey session',
    { tag: ['@vault-setup', '@session'] },
    async ({ page, browser }) => {
      const { cdp, credentialIds } = await virtualPasskey(page);
      const email = await passkeySignup(page);
      const registered = await credentialIds();

      expect(registered).toHaveLength(1);

      await page.locator('app-sidebar').getByRole('link', { name: 'Vault', exact: true }).click();

      const setup = page.getByRole('button', { name: 'Set up my vault', exact: true });

      await expect(setup).toBeVisible();

      async function reloadVault() {
        const url = page.url();
        const document = page.waitForResponse(
          (response) => response.request().isNavigationRequest() && response.url() === url,
        );

        await cdp.send('Page.reload', { ignoreCache: true });

        return document;
      }

      async function expectAuthenticatedReload() {
        const url = page.url();
        const cookies = await page.context().cookies(url);
        const response = await reloadVault();
        const html = await response.text();

        expect(cookies.some(({ name }) => name === 'visomi.sid')).toBe(true);

        expect(response.status()).toBe(200);
        expect(html).toMatch(/"auth-initial-session":\{"available":true,"session":\{[^<]+?"access":"full"/);

        await expect(page).toHaveURL(url);

        await expect(page.getByRole('heading', { name: 'Vault', exact: true })).toBeVisible();

        await expect(page.getByRole('heading', { name: 'Open your vault', exact: true })).toHaveCount(0);

        const session = await page.request.get('/api/auth/session');
        const state: unknown = await session.json();

        expect(state).toMatchObject({ access: 'full', user: { emailVerified: true }, method: 'passkey' });
      }

      await expectAuthenticatedReload();

      await setup.click();

      await page.evaluate(() => {
        Object.defineProperty(navigator.credentials, 'get', {
          value: async () => {
            throw new DOMException('Synthetic user cancellation', 'NotAllowedError');
          },
        });
      });

      const passkey = page.getByRole('button', { name: 'Set up with a passkey', exact: true });

      await passkey.click();

      await expect(page.getByRole('status').filter({ hasText: 'You canceled the request.' })).toBeVisible();

      const afterCancellation = await credentialIds();

      expect(afterCancellation).toEqual(registered);

      await expect(passkey).toBeEnabled();

      await expectAuthenticatedReload();

      await expect(passkey).toBeVisible();

      await expect(page.getByRole('button', { name: 'Use a PIN on this device', exact: true })).toHaveCount(0);

      const workspace = new URL(page.url());
      const returnTo = workspace.pathname.replace('/app/en', '') + workspace.search;
      const anonymous = await browser.newContext({ extraHTTPHeaders: authClientHeaders() });

      try {
        const response = await anonymous.request.get(workspace.href, { maxRedirects: 0 });
        const redirect = new URL(response.headers()['location'], workspace);

        expect(response.status()).toBe(302);
        expect(redirect.pathname).toBe('/app/en/auth/sign-in');
        expect(redirect.searchParams.get('returnTo')).toBe(returnTo);
      } finally {
        await anonymous.close();
      }

      await expireSession(email);

      const response = await reloadVault();

      expect(response.status()).toBe(302);

      await expect(page).toHaveURL(
        (url) => url.pathname === '/app/en/auth/sign-in' && url.searchParams.get('returnTo') === returnTo,
      );

      await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

      await expect(page).toHaveURL(workspace.href);

      await expect(passkey).toBeVisible();

      await page.goto(vaultUnlockUrl(workspace));

      await expect(page).toHaveURL(workspace.href);

      await expect(passkey).toBeVisible();
    },
  );

  test(
    'rejects another account’s passkey even when it can assert for the same RP',
    { tag: '@vault-setup' },
    async ({ page }) => {
      const { cdp, credentialIds } = await virtualPasskey(page);

      await passkeySignup(page);

      const [foreign] = await credentialIds();

      await logout(page);

      await passkeySignup(page);

      const registered = await credentialIds();
      const owned = registered.find((id) => id !== foreign)!;
      const ownedId = Buffer.from(owned, 'base64').toString('base64url');
      const list = await page.request.get('/api/auth/passkeys/vault-credentials');

      const passkeys: unknown = await list.json();

      expect(list.headers()['cache-control']).toBe('no-store');
      expect(passkeys).toEqual({ credentialIds: [ownedId] });
      expect(registered).toHaveLength(2);

      await page.goto('/app/en/vault');

      await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

      await page.evaluate(
        (bytes) => {
          const get = navigator.credentials.get.bind(navigator.credentials);

          Object.defineProperty(navigator.credentials, 'get', {
            value: (options: CredentialRequestOptions) =>
              get({
                ...options,
                publicKey: {
                  ...options.publicKey!,
                  allowCredentials: [{ type: 'public-key', id: Uint8Array.from(bytes) }],
                },
              }),
          });
        },
        [...Buffer.from(foreign, 'base64')],
      );

      const asserted: string[] = [];

      cdp.on('WebAuthn.credentialAsserted', ({ credential }) => asserted.push(credential.credentialId));

      const passkey = page.getByRole('button', { name: 'Set up with a passkey', exact: true });

      await passkey.click();

      await expect(
        page.getByRole('status').filter({ hasText: 'Use a passkey registered to this account.' }),
      ).toBeVisible();

      expect(asserted).toEqual([foreign]);
      const afterRejection = await credentialIds();

      expect(afterRejection).toEqual(registered);

      await expect(page.getByRole('button', { name: 'Use a PIN on this device', exact: true })).toHaveCount(0);

      await page.reload();

      await expect(passkey).toBeEnabled();

      await passkey.click();

      await saveRecoveryKey(page);

      await expect(openPersonal(page)).toBeVisible();

      expect(asserted).toEqual([foreign, owned]);
      const afterRetry = await credentialIds();

      expect(afterRetry).toEqual(registered);
    },
  );

  for (const { hasPrf, register, caseName } of [
    { hasPrf: true, register: legacyPasskeySignup, caseName: 'legacy registration on a PRF-capable authenticator' },
    { hasPrf: false, register: passkeySignup, caseName: 'new registration on an authenticator without PRF' },
  ]) {
    test(
      `offers a local PIN after a valid assertion without PRF (${caseName})`,
      { tag: '@vault-unlock' },
      async ({ page }) => {
        const { cdp, credentialIds } = await virtualPasskey(page, hasPrf);

        await register(page);

        const registered = await credentialIds();
        const asserted: string[] = [];

        cdp.on('WebAuthn.credentialAsserted', ({ credential }) => asserted.push(credential.credentialId));

        await page.goto('/app/en/vault');

        await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

        const pinOption = page.getByRole('button', { name: 'Use a PIN on this device', exact: true });

        await expect(pinOption).toHaveCount(0);

        await page.getByRole('button', { name: 'Set up with a passkey', exact: true }).click();

        await expect(pinOption).toBeVisible();

        expect(asserted).toEqual(registered);
        const afterUnsupported = await credentialIds();

        expect(afterUnsupported).toEqual(registered);

        await expect(page.locator('app-pin-input')).toHaveCount(0);

        await expect(openPersonal(page)).toHaveCount(0);

        await pinOption.click();

        await page.getByLabel('Local unlock PIN', { exact: true }).fill('048261');

        await page.getByLabel('Confirm your new PIN', { exact: true }).fill('048261');

        await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();

        await saveRecoveryKey(page);

        await expect(openPersonal(page)).toBeVisible();

        const afterPin = await credentialIds();

        expect(afterPin).toEqual(registered);
      },
    );
  }

  test(
    'sets up the synchronized Vault with verified PRF and no PIN',
    { tag: '@vault-setup' },
    async ({ page }, info) => {
      const { cdp, credentialIds } = await virtualPasskey(page);
      const assertions: string[] = [];
      let prfSent = false;

      cdp.on('WebAuthn.credentialAsserted', ({ credential }) => assertions.push(credential.credentialId));
      page.on('request', (request) => {
        prfSent ||= /"prf"\s*:/.test(request.postData() ?? '');
      });

      const activities = await observeBrowserActivities(page);

      await passkeySignup(page);

      const registered = await credentialIds();

      expect(registered).toHaveLength(1);

      await page.goto('/app/en/vault');

      await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

      const method = page.getByRole('region', { name: 'Choose how to open your vault', exact: true });
      const pinSetup = page.getByRole('region', { name: 'Set up a PIN', exact: true });
      const passkey = page.getByRole('button', { name: 'Set up with a passkey', exact: true });
      const choosePin = method.getByRole('button', { name: 'Use a PIN instead', exact: true });
      const choosePasskey = pinSetup.getByRole('button', { name: 'Use a passkey instead', exact: true });
      const pin = page.getByLabel('Local unlock PIN', { exact: true });
      const warning = page.locator('#vault-pin-warning');

      await expect(method.getByText('Step 1 of 3', { exact: true })).toBeVisible();

      await expect(warning).toHaveCount(0);

      await choosePin.click();

      await expect(pin).toBeFocused();

      await expect(warning).toContainText(
        "Use a PIN only if this device has no face or fingerprint unlock. It's easier to guess than a passkey.",
      );

      await expect(warning.getByRole('link', { name: 'Read about PIN risks' })).toHaveAttribute(
        'href',
        '/en/help/#vault-pin',
      );

      await expect(pinSetup.getByText('Setup requires a connection.', { exact: false })).toBeVisible();

      await expect(passkey).toHaveCount(0);

      await choosePasskey.press('Enter');

      await expect(passkey).toBeFocused();

      await expect(warning).toHaveCount(0);

      await expect(pin).toHaveCount(0);

      await passkey.click();

      await expect(page.getByText('Step 2 of 3', { exact: true })).toBeVisible();

      await saveRecoveryKey(page);

      await expect(openPersonal(page)).toBeVisible();

      await expect(openPersonal(page)).toBeVisible();

      expect(assertions).toEqual(registered);
      const afterSetup = await credentialIds();

      expect(afterSetup).toEqual(registered);

      await expect(page.locator('app-pin-input')).toHaveCount(0);

      const workspace = page.url();

      await page.reload();

      await expect(page).toHaveURL(vaultUnlockUrl(workspace));

      const locked = page.getByRole('region', { name: 'Open your vault', exact: true });
      const usePasskey = locked.getByRole('button', { name: 'Use a passkey', exact: true });

      await expectCenteredCard(locked);

      await expect(page.locator('app-sidebar').getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();

      await expect(locked.getByLabel('Local unlock PIN', { exact: true })).toHaveCount(0);

      await expect(usePasskey).toBeEnabled();

      expect(assertions).toEqual(registered);

      await usePasskey.focus();

      await expect(usePasskey).toBeFocused();

      await page.screenshot({ path: info.outputPath('vault-passkey-locked-desktop.png'), animations: 'disabled' });

      await usePasskey.press('Enter');

      await expect(openPersonal(page)).toBeVisible();

      expect(assertions).toEqual([...registered, ...registered]);
      const afterUnlock = await credentialIds();

      expect(afterUnlock).toEqual(registered);

      const durationMs = expect.any(Number);
      const phase = { kind: 'vault_phase', outcome: 'success', temperature: 'cold', durationMs };

      await expect
        .poll(() => activities)
        .toEqual(
          expect.arrayContaining([
            { kind: 'flow', flow: 'vault_unlock', outcome: 'success', durationMs },
            { ...phase, phase: 'click_to_webauthn' },
            { ...phase, phase: 'webauthn_result', prfOutputs: 'both' },
          ]),
        );

      expect(prfSent).toBe(false);
    },
  );
});
