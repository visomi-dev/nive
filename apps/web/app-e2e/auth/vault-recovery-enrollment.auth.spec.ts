import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  personalTopic,
  completeVaultPull,
  expectLedgerAccount,
  ledgerAccount,
  publishLedgerAccount,
} from './support/ledger';
import {
  authClientHeaders,
  expect,
  expectLockedHome,
  passwordStart,
  startVaultRecovery,
  saveRecoveryWords,
  signup,
  test,
  waitForRequestWindow,
  virtualPasskey,
  createAccountPasskey,
} from './support/fixtures';
import { beginVault, localPin, makeVault, pin } from './support/vault-recovery';

const legacyAccount = 'Synthetic legacy note';

async function beginExistingVaultRecovery(page: Page) {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  const email = await signup(page);

  // Start with a signed bootstrap containing only the primary member.
  await page.route(
    '**/devices/bootstrap',
    async (route) => {
      const { primary } = route.request().postDataJSON();
      const response = await route.fetch({ postData: { primary } });

      await route.fulfill({ response });
    },
    { times: 1 },
  );

  const vault = await makeVault(page, 'Set up my vault', legacyAccount);

  await page.getByRole('link', { name: 'Your 12 words', exact: true }).click();

  const recoveryPin = localPin(page);
  const recoverySetup = page.getByRole('button', { name: 'Set up a vault backup', exact: true });

  await recoveryPin.fill(pin);

  await expect(recoveryPin.locator('..').locator('.slot-character')).toHaveText(Array(pin.length).fill('•'));

  await expect(recoverySetup).toBeEnabled();

  await recoverySetup.press('Enter');

  return { email, vault };
}

test('finishes recovery approval when the user opens personal finances', { tag: '@recovery' }, async ({ page }) => {
  let forwardApproval!: () => void;
  const heldApproval = new Promise<void>((resolve) => {
    forwardApproval = resolve;
  });

  await beginExistingVaultRecovery(page);

  await page.route(
    '**/devices/approve',
    async (route) => {
      await heldApproval;

      await route.continue();
    },
    { times: 1 },
  );

  const navigate = async () => {
    try {
      await Promise.all([page.waitForRequest('**/devices/approve'), saveRecoveryWords(page)]);

      await expect(
        page.getByText('Keep your 12 words until you can check your backup online.', { exact: true }),
      ).toHaveCount(0);

      await page
        .getByRole('navigation', { name: 'Primary navigation' })
        .getByRole('link', { name: 'Personal', exact: true })
        .click();

      await expect(page).toHaveURL(/\/personal(?:[?#]|$)/);
    } finally {
      forwardApproval();
    }
  };

  const [approved, pull] = await Promise.all([
    page.waitForResponse('**/devices/approve'),
    page.waitForRequest(
      (request) => request.url().endsWith('/sync/pull') && new URL(page.url()).pathname.endsWith('/personal'),
    ),
    navigate(),
  ]);

  expect(approved.ok()).toBe(true);

  const response = await pull.response();

  expect(response?.ok(), `Vault pull returned HTTP ${response?.status() ?? 'no response'}`).toBe(true);
  expect(pull.postDataJSON().authorization.epoch).toBe(approved.request().postDataJSON().payload.epoch);

  await personalTopic(page, 'accounts');

  await expect(ledgerAccount(page, legacyAccount)).toBeVisible();

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');
});

test(
  'enrolls recovery on an existing vault and restores it with an existing passkey',
  { tag: '@recovery' },
  async ({ page, browser, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires a Chromium virtual PRF authenticator');

    // Provisioning and restoration are separated by a real account-window boundary.
    test.setTimeout(120_000);

    const { email, vault } = await beginExistingVaultRecovery(page);
    const phrase = await completeVaultPull(page, () => saveRecoveryWords(page));

    await expect(page.getByText('Your vault backup is ready to use.', { exact: true })).toBeVisible();

    await expect(page.getByText('Keep your 12 words and set up a new backup.', { exact: true })).toHaveCount(0);

    const updated = 'Synthetic edit after enrolling recovery';

    await page.goBack();

    await publishLedgerAccount(page, updated);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    await waitForRequestWindow(32);

    await page.context().close();

    const fresh = await browser.newContext({
      extraHTTPHeaders: authClientHeaders(),
      baseURL: info.project.use.baseURL,
    });

    try {
      const peer = await fresh.newPage();
      const { credentialIds } = await virtualPasskey(peer);

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await peer.getByLabel('Verification code', { exact: true }).fill(code);

      await expectLockedHome(peer);

      await createAccountPasskey(peer, email);

      await peer.goto(vault.url);

      const enrolled = await credentialIds();

      expect(enrolled).toHaveLength(1);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(peer);

      await peer.getByLabel('Your 12 words', { exact: true }).fill(phrase);

      await peer.getByRole('button', { name: 'Recover with fingerprint or face', exact: true }).click();

      await peer.getByRole('link', { name: 'View my Personal vault', exact: true }).click();

      await expectLedgerAccount(peer, updated);

      const after = await credentialIds();

      expect(after).toEqual(enrolled);
    } finally {
      await fresh.close();
    }
  },
);

test(
  'recovers a competing setup using one deliberately created passkey after cancellation',
  { tag: ['@vault-setup', '@recovery'] },
  async ({ page, browser, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Uses the Chromium virtual authenticator credential inventory');
    test.slow();
    const email = await signup(page);

    await beginVault(page, 'Set up my vault');

    const other = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await other.newPage();
      const { credentialIds } = await virtualPasskey(peer);

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await peer.getByLabel('Verification code', { exact: true }).fill(code);

      await expect(peer).toHaveURL('/app/en/welcome');

      await expect(peer.getByRole('heading', { name: 'We’re setting up your vault', exact: true })).toBeVisible();

      await beginVault(peer, 'Continue vault setup');

      expect(peer.url()).toBe(page.url());

      const phrase = await completeVaultPull(page, () => saveRecoveryWords(page));

      await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

      const note = 'Synthetic winning setup';

      await publishLedgerAccount(page, note);

      await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

      await waitForRequestWindow(26);

      const [loser] = await Promise.all([
        peer.waitForResponse((response) => response.url().endsWith('/devices/bootstrap')),
        saveRecoveryWords(peer),
      ]);

      expect(loser.status()).toBe(409);

      const workspace = page.url();

      await page.close();

      await waitForRequestWindow(26);

      await peer.goto(workspace);

      const security = await peer.getByRole('link', { name: 'Link a device', exact: true }).getAttribute('href');

      await peer.goto(security!);

      await startVaultRecovery(peer);

      const recover = peer.getByRole('button', { name: 'Recover with fingerprint or face', exact: true });
      const create = peer.getByRole('link', { name: 'Create my passkey', exact: true });

      await expect(create).toBeVisible();

      await expect(peer.getByRole('button', { name: 'Use a PIN', exact: true })).toBeVisible();

      const pairingPath = new URL(peer.url());
      const returnTo = pairingPath.pathname.replace(/^\/app\/en/, '') + pairingPath.search + pairingPath.hash;

      await create.click();

      await expect(peer).toHaveURL((url) => url.searchParams.get('returnTo') === returnTo);

      await createAccountPasskey(peer, email, returnTo);

      await startVaultRecovery(peer);

      await peer.getByLabel('Your 12 words', { exact: true }).fill(phrase);

      await peer.evaluate(() => {
        const original = navigator.credentials.get.bind(navigator.credentials);

        Object.defineProperty(navigator.credentials, 'get', {
          configurable: true,
          value: async () => {
            Object.defineProperty(navigator.credentials, 'get', { configurable: true, value: original });

            throw new DOMException('Synthetic cancellation', 'NotAllowedError');
          },
        });
      });

      await recover.click();

      await expect(
        peer.getByRole('status').filter({ hasText: 'You canceled the request. Your vault is still locked.' }),
      ).toBeVisible({ timeout: 30_000 });

      const afterCreate = await credentialIds();

      expect(afterCreate).toHaveLength(1);

      const words = peer.getByLabel('Your 12 words', { exact: true });

      await expect
        .poll(async () => {
          const value = await words.inputValue();

          return value.length;
        })
        .toBe(0);

      await words.fill(phrase);

      await peer.getByRole('button', { name: 'Retry unfinished vaults', exact: true }).click();

      await waitForRequestWindow(36);

      await peer.getByRole('link', { name: 'View my Personal vault', exact: true }).click();

      await expectLedgerAccount(peer, note);

      const afterRetry = await credentialIds();

      expect(afterRetry).toEqual(afterCreate);
    } finally {
      await other.close();
    }
  },
);
