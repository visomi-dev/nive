import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectLedgerAccount, publishLedgerAccount } from './support/ledger';
import {
  authClientHeaders,
  expect,
  passwordStart,
  signup,
  test,
  virtualPasskey,
  surfacePath,
} from './support/fixtures';

const directory = '/en/vault';
const pin = '048261';
const localPin = (page: Page) => page.getByLabel('Local unlock PIN', { exact: true });
const confirmPin = (page: Page) => page.getByLabel('Confirm your new PIN', { exact: true });

async function clipboardReader(page: Page) {
  const allowed = await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'])
    .then(
      () => true,
      () => false,
    );

  if (allowed) {
    return () => page.evaluate(() => navigator.clipboard.readText());
  }

  let copied = '';

  await page.exposeFunction('captureRecoveryClipboard', (text: string) => {
    copied = text;
  });

  await page.addInitScript(() => {
    const capture = (window as typeof window & { captureRecoveryClipboard: (text: string) => Promise<void> })
      .captureRecoveryClipboard;

    Object.defineProperty(navigator, 'clipboard', { value: { writeText: capture } });
  });

  return () => copied;
}

async function startVault(page: Page, usePasskey: boolean) {
  if (usePasskey) {
    await virtualPasskey(page);
  } else {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));
  }

  const email = await signup(page);

  if (usePasskey) {
    await page.goto(surfacePath('app', '/en/security/passkeys'));

    await page.getByRole('button', { name: 'Add a passkey', exact: true }).click();

    await expect(page.getByRole('status').filter({ hasText: 'Passkey added.' })).toBeVisible();
  }

  await page.goto(directory);

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (!usePasskey) {
    await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

    await localPin(page).fill(pin);

    await confirmPin(page).fill(pin);
  }

  const setup = page.getByRole('button', {
    name: usePasskey ? 'Set up with a passkey' : 'Set up with PIN',
    exact: true,
  });
  let challenges = 0;
  const [challenge] = await Promise.all([
    // Setup requests the primary device challenge first, then the recovery challenge.
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname.endsWith('/domains/private-resources/devices/request') &&
        (!response.ok() || ++challenges === 2),
    ),
    setup.click(),
  ]);

  expect(challenge.ok(), `Vault setup challenge returned HTTP ${challenge.status()}`).toBe(true);

  return email;
}

test(
  'copies a recovery key on mobile and restores the vault by pasting it in another context',
  { tag: '@recovery' },
  async ({ browser, browserName, page: peer }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName === 'firefox', 'Mobile viewport emulation requires Chromium or WebKit');

    const mobile = await browser.newContext({
      baseURL: info.project.use.baseURL,
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const page = await mobile.newPage();
      const readClipboard = await clipboardReader(page);
      const email = await startVault(page, browserName === 'chromium');
      const touchOnly = await page.evaluate(() => matchMedia('(pointer: coarse) and (hover: none)').matches);
      const recovery = page.getByRole('region', { name: 'Save your recovery key', exact: true });
      const confirm = recovery.getByRole('button', { name: 'I saved my recovery key', exact: true });

      expect(touchOnly).toBe(true);

      await expect(confirm).toBeDisabled();

      await expect(recovery.getByRole('link', { name: 'Download recovery key (.txt)', exact: true })).toHaveCount(0);

      await recovery.getByRole('button', { name: 'Copy recovery key', exact: true }).tap();

      await expect(recovery.getByRole('status')).toHaveText('Recovery key copied.');

      await expect(confirm).toBeEnabled();

      const copied = await readClipboard();
      const phrase = await recovery.locator('[data-vault-recovery-phrase]').innerText();

      expect(copied.startsWith('# Nive recovery key\n')).toBe(true);

      await confirm.tap();

      await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Vault synced');

      const note = 'Synthetic note recovered from the clipboard';

      await publishLedgerAccount(page, note);

      const workspace = page.url();

      await mobile.close();

      await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await peer.getByLabel('Verification code', { exact: true }).fill(code);

      await expect(peer.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

      await peer.goto(workspace);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await peer.getByText('Use recovery key', { exact: true }).click();

      await peer.getByRole('textbox', { name: 'Or paste your recovery key', exact: true }).fill(copied);

      await peer.getByLabel('Recovery passphrase', { exact: true }).fill(phrase);

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await peer.getByRole('button', { name: 'Recover with PIN', exact: true }).click();

      await peer.getByRole('link', { name: 'Open your vault', exact: true }).click();

      await expectLedgerAccount(peer, note);
    } finally {
      await mobile.close();
    }
  },
);
