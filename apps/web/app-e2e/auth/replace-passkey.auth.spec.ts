import { readMailCode } from '@visomi-stack/dev-testing';
import type { Page } from '@playwright/test';

import { button, inspectCredential, link, signIn } from './support/combined-passkey';
import {
  authClientHeaders,
  createAccountPasskey,
  expect,
  saveRecoveryWords,
  signup,
  test,
  virtualPasskey,
} from './support/fixtures';
import { createHousehold, householdHome } from './support/household';

const directory = process.env['REPLACEMENT_SCREENSHOTS'];
const path = '/en/vault/passkeys';
const endpoint = '**/auth/passkeys/change/replace';
const pin = '048261';

test.use({ viewport: { width: 390, height: 844 }, colorScheme: 'light' });

async function shot(page: Page, name: string) {
  if (!directory) {
    return;
  }

  await page.evaluate(() => document.fonts.ready);

  await page.screenshot({ path: `${directory}/${name}.png`, animations: 'disabled' });
}

test(
  'replaces the old passkey after explicit proof and resumes the vaults after an incomplete rewrap',
  { tag: ['@passkeys', '@vault-unlock', '@household'] },
  async ({ page, browser, browserName, context }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Virtual WebAuthn requires Chromium CDP.
    test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn');

    test.slow();
    const email = await signup(page);
    const { cdp, authenticatorId, credentialIds } = await virtualPasskey(page);

    await createAccountPasskey(page, email);

    await page.goto('/en/vault');

    await button(page, 'Set up my vault').click();

    await button(page, 'Use a PIN').click();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

    await button(page, 'Create PIN').click();

    await saveRecoveryWords(page);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    await householdHome(page);

    await expect(button(page, 'Create Household')).toBeEnabled();

    await createHousehold(page);

    await page.goto(path);

    await expect(button(page, 'Replace passkey')).toBeEnabled();

    await shot(page, '01-passkeys');

    await button(page, 'Replace passkey').click();

    await expect(button(page, 'Send a code by email')).toBeVisible();

    await shot(page, '02-proof-options');

    await button(page, 'Send a code by email').click();

    await expect(page.getByLabel('Verification code', { exact: true })).toBeVisible();

    await shot(page, '03-email-code');

    const code = await readMailCode(email);

    await page.getByLabel('Verification code', { exact: true }).fill(code);

    await button(page, 'Verify').click();

    await expect(page.getByRole('heading', { name: 'Personal vault', exact: true })).toBeVisible();

    await button(page, 'Cancel').click();

    await button(page, 'Replace passkey').click();

    await button(page, 'Use your current passkey').click();

    await expect(page.getByRole('heading', { name: 'Personal vault', exact: true })).toBeVisible();

    await shot(page, '04-check-vaults');

    const personal = page.getByRole('region', { name: 'Personal vault', exact: true });
    const household = page.getByRole('region', { name: 'Household vault', exact: true });

    await personal.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(personal.getByText('PIN confirmed.', { exact: true })).toBeVisible();

    await button(page, 'Check vaults').click();

    await expect(page.getByText('Set up a PIN or 12 words for Household vault.', { exact: true })).toBeVisible();

    await shot(page, '05-backup-required');

    await household.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(household.getByText('PIN confirmed.', { exact: true })).toBeVisible();

    await button(page, 'Check vaults').click();

    await expect(button(page, 'Create new passkey')).toBeVisible();

    await shot(page, '06-create-passkey');

    const [oldId] = await credentialIds();

    // This switches the virtual provider after old-key proof. The server still holds the old key.
    await cdp.send('WebAuthn.removeCredential', { authenticatorId, credentialId: oldId });

    const oldSession = await page.request.get('/api/auth/session').then((result) => result.json());
    const cookies = await context.cookies(page.url());
    const previousCookie = cookies.find(({ name }) => name === 'visomi.sid');

    expect(previousCookie).toBeDefined();
    const staged = page.waitForResponse(`${endpoint}/registration/verify`);
    const committed = page.waitForResponse(`${endpoint}/commit`);

    await button(page, 'Create new passkey').click();

    const registration = await staged;

    await expect(button(page, 'Confirm new passkey')).toBeEnabled();

    await shot(page, '07-confirm-new-passkey');

    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);

      navigator.credentials.get = async (options) => {
        const credential = await get(options);

        if (credential instanceof PublicKeyCredential) {
          const extensions = credential.getClientExtensionResults();

          if (extensions.prf?.results?.second) {
            delete extensions.prf.results.second;
            Object.defineProperty(credential, 'getClientExtensionResults', { value: () => extensions });
          }
        }

        return credential;
      };
    });

    await button(page, 'Confirm new passkey').click();

    const swap = await committed;

    expect(registration.status()).toBe(200);
    expect(swap.status()).toBe(200);
    inspectCredential(registration.request(), true, true);
    inspectCredential(swap.request(), false, true);
    const next = await swap.json();

    expect(next.csrfToken).not.toBe(oldSession.csrfToken);
    const rotatedCookies = await context.cookies(page.url());
    const newCookie = rotatedCookies.find(({ name }) => name === 'visomi.sid');

    expect(newCookie?.value).not.toBe(previousCookie?.value);

    await expect(page.getByText('You replaced your passkey.', { exact: true })).toBeVisible();

    await expect(page.getByRole('heading', { name: 'Finish updating this device' })).toBeVisible();

    await expect(personal).toHaveCount(0);

    await expect(household).toBeVisible();

    await expect(credentialIds()).resolves.toHaveLength(1);

    await shot(page, '08-replaced-household-pending');

    await page.reload();

    await expect(button(page, 'Replace passkey')).toBeEnabled();

    await expect(page.getByRole('heading', { name: 'Finish updating this device' })).toBeVisible();

    await shot(page, '09-resume-after-reload');

    await household.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(page.getByRole('heading', { name: 'Finish updating this device' })).toHaveCount(0);

    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    const secondBrowser = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
    });

    try {
      const peer = await secondBrowser.newPage();
      const synced = await virtualPasskey(peer);

      await synced.cdp.send('WebAuthn.addCredential', {
        authenticatorId: synced.authenticatorId,
        credential: credentials[0],
      });

      await signIn(peer);

      await expect(peer).toHaveURL('/en/vault?open=combined');

      await expect(link(peer, 'Link a device')).toBeVisible();

      await shot(peer, '10-new-browser');
    } finally {
      await secondBrowser.close();
    }
  },
);
