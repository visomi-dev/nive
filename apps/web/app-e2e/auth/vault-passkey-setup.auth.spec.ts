import type { Browser, Page } from '@playwright/test';

import {
  authClientHeaders,
  enrollVaultPasskey,
  saveRecoveryWords,
  expect,
  expireSession,
  observeBrowserActivities,
  passkeySignup,
  test,
  vaultUnlockUrl,
  virtualPasskey,
} from './support/fixtures';
import { expectCenteredCard, openPersonal, personalTopic } from './support/ledger';
import { pinSignInOnlyProviders } from './support/sign-in-providers';

const signInRp = 'nive.localhost';
const vaultRp = 'vault.nive.localhost';

async function cancelVaultCeremony(page: Page, operation: 'create' | 'get') {
  await page.evaluate((method) => {
    Object.defineProperty(navigator.credentials, method, {
      value: async () => {
        throw new DOMException('Synthetic user cancellation', 'NotAllowedError');
      },
    });
  }, operation);
}

async function expectSeparatePasskeys(
  credentialIds: (rpId?: string) => Promise<string[]>,
  signIn: string[],
  unlock: string[],
) {
  const checks = [credentialIds(signInRp), credentialIds(vaultRp), credentialIds()];
  const [signInIds, unlockIds, all] = await Promise.all(checks);

  expect(signInIds).toEqual(signIn);
  expect(unlockIds).toEqual(unlock);
  expect(all).toHaveLength(signIn.length + unlock.length);
}

async function suppressPrfResult(page: Page) {
  await page.evaluate(() => {
    const get = navigator.credentials.get.bind(navigator.credentials);

    Object.defineProperty(navigator.credentials, 'get', {
      // Preserve the real assertion while simulating a missing PRF result.
      value: (options: CredentialRequestOptions) =>
        get({ ...options, publicKey: { ...options.publicKey!, extensions: {} } }),
    });
  });
}

async function otherAccountPasskey(browser: Browser, baseURL?: string) {
  const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

  try {
    const peer = await context.newPage();
    const virtual = await virtualPasskey(peer);

    await passkeySignup(peer);

    await enrollVaultPasskey(peer, '/en/vault');

    const { credentials } = await virtual.cdp.send('WebAuthn.getCredentials', {
      authenticatorId: virtual.authenticatorId,
    });

    expect(credentials.map(({ rpId }) => rpId).sort()).toEqual([signInRp, vaultRp]);

    return credentials.find(({ rpId }) => rpId === vaultRp)!;
  } finally {
    await context.close();
  }
}

async function legacyPasskeySignup(page: Page) {
  // Recreate the registration options shipped in 463ab0b on a PRF-capable authenticator.
  await page.route(
    (url) => url.pathname === '/auth/passkeys/registration/options',
    async (route) => {
      const response = await route.fetch();
      const registration: { options: { extensions?: { prf?: unknown } } } = await response.json();

      delete registration.options.extensions?.prf;

      await route.fulfill({ response, json: registration });
    },
  );

  return passkeySignup(page);
}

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

      const signIn = await credentialIds(signInRp);
      const directory = '/en/vault';
      const resume = page.getByRole('button', { name: 'Continue vault setup', exact: true });
      const open = page.getByRole('button', { name: /^Personal vault/ });
      const passkey = page.getByRole('button', { name: 'Use fingerprint or face', exact: true });
      const personal = openPersonal(page);

      await page.goto(directory);

      await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

      await expect(passkey).toBeVisible();

      const workspace = page.url();

      await cancelVaultCeremony(page, 'get');

      await passkey.click();

      await expect(page.getByRole('status').filter({ hasText: 'You canceled the request.' })).toBeVisible();

      const unlock = await credentialIds(vaultRp);

      expect(signIn).toHaveLength(1);
      expect(unlock).toHaveLength(1);

      await page.goto(directory);

      await expect(resume).toBeVisible();

      await expect(open).toHaveCount(0);

      // Keep the deliberately repeated setup visits within the gateway's per-address budget.
      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await resume.click();

      await expect(page).toHaveURL(workspace);

      let stagedBody: string | null = null;

      await page.route(
        '**/devices/bootstrap',
        (route) => {
          stagedBody = route.request().postData();

          return route.fulfill({ status: 503, json: { error: 'persistence_unavailable' } });
        },
        { times: 1 },
      );

      await passkey.click();

      await saveRecoveryWords(page);

      await expect(
        page.getByRole('status').filter({ hasText: 'Keep your 12 words until you can check your backup online.' }),
      ).toHaveText(
        'We couldn’t open your vault. Try again later. Keep your 12 words until you can check your backup online.',
      );

      await expect(personal).toHaveCount(0);

      await expect(page.getByRole('heading', { name: 'Unlock your vault', exact: true })).toHaveCount(0);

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
          const sameBootstrap = stagedBody !== null && route.request().postData() === stagedBody;

          expect(sameBootstrap).toBe(true);

          const committed = await route.fetch();

          expect(committed.ok()).toBe(true);

          await route.abort('failed');
        },
        { times: 1 },
      );

      await passkey.click();

      await expect(page.getByRole('status').filter({ hasText: 'Your vault backup is ready to use.' })).toBeVisible();

      await expect(page.locator('[data-vault-recovery-words] li')).toHaveCount(0);

      await expect(personal).toBeVisible();

      await expectSeparatePasskeys(credentialIds, signIn, unlock);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await page.goto(directory);

      await expect(page.getByRole('heading', { name: 'Vaults', exact: true })).toBeVisible();

      await expect(open).toHaveCount(1);

      await expect(resume).toHaveCount(0);

      await open.click();

      await expect(page).toHaveURL(vaultUnlockUrl(workspace));

      await expect(page.getByRole('heading', { name: 'Unlock your vault', exact: true })).toBeVisible();

      const [firstPull] = await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/sync/pull')),
        page.getByRole('button', { name: 'Use a passkey', exact: true }).click(),
      ]);

      expect(firstPull.status()).toBe(200);

      await personal.click();

      await personalTopic(page, 'accounts');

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

      await page.goto('/en/vault');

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

        await expect(page.getByRole('heading', { name: /^(Vaults|Personal vault)$/ })).toBeVisible();

        await expect(page.getByRole('heading', { name: 'Unlock your vault', exact: true })).toHaveCount(0);

        const session = await page.request.get('/api/auth/session');
        const state: unknown = await session.json();

        expect(state).toMatchObject({ access: 'full', user: { emailVerified: true }, method: 'passkey' });
      }

      await expectAuthenticatedReload();

      await setup.click();

      await cancelVaultCeremony(page, 'create');

      const passkey = page.getByRole('button', { name: 'Use fingerprint or face', exact: true });

      await passkey.click();

      await expect(page.getByRole('status').filter({ hasText: 'You canceled the request.' })).toBeVisible();

      const afterCancellation = await credentialIds();

      expect(afterCancellation).toEqual(registered);

      await expect(passkey).toBeEnabled();

      await expectAuthenticatedReload();

      await expect(passkey).toBeVisible();

      await expect(
        page
          .getByRole('region', { name: 'Choose how to unlock your vault', exact: true })
          .filter({ hasNot: passkey })
          .getByRole('button', { name: 'Use a PIN', exact: true }),
      ).toHaveCount(0);

      const workspace = new URL(page.url());
      const returnTo = workspace.pathname.replace('/en', '') + workspace.search;
      const anonymous = await browser.newContext({ extraHTTPHeaders: authClientHeaders() });

      try {
        const response = await anonymous.request.get(workspace.href, { maxRedirects: 0 });
        const redirect = new URL(response.headers()['location'], workspace);

        expect(response.status()).toBe(302);
        expect(redirect.pathname).toBe('/en/auth/sign-in');
        expect(redirect.searchParams.get('returnTo')).toBe(returnTo);
      } finally {
        await anonymous.close();
      }

      await expireSession(email);

      await pinSignInOnlyProviders(page);

      const response = await reloadVault();

      expect(response.status()).toBe(302);

      await expect(page).toHaveURL(
        (url) => url.pathname === '/en/auth/sign-in' && url.searchParams.get('returnTo') === returnTo,
      );

      await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

      await expect(page).toHaveURL(workspace.href);

      await expect(passkey).toBeVisible();

      await page.goto(vaultUnlockUrl(workspace));

      await expect(page).toHaveURL(workspace.href);

      await expect(passkey).toBeVisible();

      await expectAuthenticatedReload();

      await expect(passkey).toBeVisible();
    },
  );

  test(
    'rejects another account’s passkey even when it can assert for the same RP',
    { tag: '@vault-setup' },
    async ({ page, browser, baseURL }) => {
      const { cdp, authenticatorId, credentialIds } = await virtualPasskey(page);
      const foreign = await otherAccountPasskey(browser, baseURL);

      await passkeySignup(page);

      await enrollVaultPasskey(page, '/en/vault');

      const [owned] = await credentialIds(vaultRp);

      await cdp.send('WebAuthn.addCredential', { authenticatorId, credential: foreign });

      const foreignId = foreign.credentialId;
      const registered = await credentialIds();
      const unlock = await credentialIds(vaultRp);
      const ownedId = Buffer.from(owned, 'base64').toString('base64url');
      const list = await page.request.get('/api/auth/passkeys/vault-credentials');

      const passkeys: unknown = await list.json();

      expect(list.headers()['cache-control']).toBe('no-store');
      expect(passkeys).toEqual({ credentialIds: [ownedId] });
      expect(unlock).toHaveLength(2);
      expect(registered).toHaveLength(3);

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
        [...Buffer.from(foreignId, 'base64')],
      );

      const asserted: string[] = [];

      cdp.on('WebAuthn.credentialAsserted', ({ credential }) => asserted.push(credential.credentialId));

      const passkey = page.getByRole('button', { name: 'Use fingerprint or face', exact: true });

      await passkey.click();

      await expect(
        page
          .getByRole('status')
          .filter({ hasText: 'Use a vault passkey. You can manage your keys in Vault passkeys.' }),
      ).toBeVisible();

      expect(asserted).toEqual([foreignId]);
      const afterRejection = await credentialIds();

      expect(afterRejection).toEqual(registered);

      await expect(
        page
          .getByRole('region', { name: 'Choose how to unlock your vault', exact: true })
          .filter({ hasNot: passkey })
          .getByRole('button', { name: 'Use a PIN', exact: true }),
      ).toHaveCount(0);

      await page.reload();

      await expect(passkey).toBeEnabled();

      await passkey.click();

      await saveRecoveryWords(page);

      await expect(openPersonal(page)).toBeVisible();

      expect(asserted).toEqual([foreignId, owned]);
      const afterRetry = await credentialIds();

      expect(afterRetry).toEqual(registered);
    },
  );

  for (const { hasPrf, register, prepare, verifiedCount, caseName } of [
    {
      hasPrf: true,
      register: legacyPasskeySignup,
      prepare: suppressPrfResult,
      verifiedCount: 1,
      caseName: 'an assertion returns no PRF result',
    },
    {
      hasPrf: false,
      register: passkeySignup,
      prepare: () => undefined,
      verifiedCount: 0,
      caseName: 'the authenticator cannot enroll a PRF credential',
    },
  ]) {
    test(`offers a local PIN when ${caseName}`, { tag: '@vault-unlock' }, async ({ page }) => {
      const { cdp, credentialIds } = await virtualPasskey(page, hasPrf);

      await register(page);

      const signIn = await credentialIds(signInRp);
      const asserted: string[] = [];

      cdp.on('WebAuthn.credentialAsserted', ({ credential }) => asserted.push(credential.credentialId));

      await page.goto('/en/vault');

      await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

      await prepare(page);

      const passkey = page.getByRole('button', { name: 'Use fingerprint or face', exact: true });
      const pinOption = page
        .getByRole('region', { name: 'Choose how to unlock your vault', exact: true })
        .filter({ hasNot: passkey })
        .getByRole('button', { name: 'Use a PIN', exact: true });

      await expect(pinOption).toHaveCount(0);

      await passkey.click();

      await expect(pinOption).toBeVisible();

      const unlock = await credentialIds(vaultRp);
      const list = await page.request.get('/api/auth/passkeys/vault-credentials');
      const verified = unlock.slice(0, verifiedCount);
      const directory: unknown = await list.json();

      expect(unlock).toHaveLength(1);
      expect(asserted).toEqual(verified);

      await expectSeparatePasskeys(credentialIds, signIn, unlock);

      expect(directory).toEqual({
        credentialIds: verified.map((id) => Buffer.from(id, 'base64').toString('base64url')),
      });

      await expect(page.locator('app-pin-input')).toHaveCount(0);

      await expect(openPersonal(page)).toHaveCount(0);

      await pinOption.click();

      await page.getByLabel('Your PIN', { exact: true }).fill('048261');

      await page.getByLabel('Repeat your PIN', { exact: true }).fill('048261');

      await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

      await saveRecoveryWords(page);

      await expect(openPersonal(page)).toBeVisible();

      await expectSeparatePasskeys(credentialIds, signIn, unlock);
    });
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

      const signIn = await credentialIds(signInRp);

      expect(signIn).toHaveLength(1);

      await expectSeparatePasskeys(credentialIds, signIn, []);

      await page.goto('/en/vault');

      await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

      const method = page.getByRole('region', { name: 'Choose how to unlock your vault', exact: true });
      const pinSetup = page.getByRole('region', { name: 'Set up a PIN', exact: true });
      const passkey = page.getByRole('button', { name: 'Use fingerprint or face', exact: true });
      const choosePin = method.getByRole('button', { name: 'Use a PIN', exact: true });
      const choosePasskey = pinSetup.getByRole('button', { name: 'Use a passkey instead', exact: true });
      const pin = page.getByLabel('Your PIN', { exact: true });
      const warning = page.locator('#vault-pin-warning');

      await expect(method.getByText('Step 1 of 3', { exact: true })).toHaveCount(0);

      await expect(warning).toHaveCount(0);

      await choosePin.click();

      await expect(pin).toBeFocused();

      await expect(warning).toContainText('A PIN is easier to guess than a passkey.');

      await expect(warning.getByRole('link', { name: 'Read about PIN risks' })).toHaveAttribute(
        'href',
        '/en/help/#vault-pin',
      );

      const connectionHelp = pinSetup.getByText('Go online to create a PIN.', { exact: true });

      await expect(connectionHelp).toHaveCount(0);

      await page.context().setOffline(true);

      await expect(connectionHelp).toBeVisible();

      await page.context().setOffline(false);

      await expect(connectionHelp).toHaveCount(0);

      await expect(passkey).toHaveCount(0);

      await choosePasskey.press('Enter');

      await expect(passkey).toBeFocused();

      await expect(warning).toHaveCount(0);

      await expect(pin).toHaveCount(0);

      await passkey.click();

      await expect(page.getByRole('heading', { name: 'Save your 12 words', exact: true })).toBeVisible();

      await saveRecoveryWords(page);

      await expect(openPersonal(page)).toBeVisible();

      await expect(openPersonal(page)).toBeVisible();

      const unlock = await credentialIds(vaultRp);

      expect(unlock).toHaveLength(1);
      expect(assertions).toEqual(unlock);

      await expectSeparatePasskeys(credentialIds, signIn, unlock);

      await expect(page.locator('app-pin-input')).toHaveCount(0);

      const workspace = page.url();

      await page.reload();

      await expect(page).toHaveURL(vaultUnlockUrl(workspace));

      const locked = page.getByRole('region', { name: 'Unlock your vault', exact: true });
      const usePasskey = locked.getByRole('button', { name: 'Use a passkey', exact: true });

      await expectCenteredCard(locked);

      await expect(page.getByRole('navigation', { name: 'Primary navigation', exact: true })).toHaveCount(0);

      await expect(locked.getByLabel('Your PIN', { exact: true })).toHaveCount(0);

      await expect(usePasskey).toBeEnabled();

      expect(assertions).toEqual(unlock);

      await usePasskey.focus();

      await expect(usePasskey).toBeFocused();

      await page.screenshot({ path: info.outputPath('vault-passkey-locked-desktop.png'), animations: 'disabled' });

      await usePasskey.press('Enter');

      await expect(openPersonal(page)).toBeVisible();

      expect(assertions).toEqual([...unlock, ...unlock]);

      await expectSeparatePasskeys(credentialIds, signIn, unlock);

      expect(activities).toEqual([]);

      expect(prfSent).toBe(false);
    },
  );
});
