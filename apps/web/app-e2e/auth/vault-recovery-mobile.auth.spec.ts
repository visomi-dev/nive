import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectLedgerAccount, publishLedgerAccount } from './support/ledger';
import { expectVaultCopyFits } from './support/site-data-eviction';
import {
  authClientHeaders,
  expect,
  expectLockedHome,
  passwordStart,
  signup,
  test,
  virtualPasskey,
  createAccountPasskey,
  startVaultRecovery,
} from './support/fixtures';

const directory = '/app/en/vault';
const pin = '048261';
const localPin = (page: Page) => page.getByLabel('Your PIN', { exact: true });
const confirmPin = (page: Page) => page.getByLabel('Repeat your PIN', { exact: true });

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
    await createAccountPasskey(page, email);
  }

  await page.goto(directory);

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (!usePasskey) {
    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await localPin(page).fill(pin);

    await confirmPin(page).fill(pin);
  }

  const setup = page.getByRole('button', {
    name: usePasskey ? 'Use fingerprint or face' : 'Create PIN',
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
  'recovers on a phone with only the 12 words after losing every enrolled device',
  { tag: '@recovery' },
  async ({ browser, browserName, page: peer }, info) => {
    const mobile = await browser.newContext({
      baseURL: info.project.use.baseURL,
      hasTouch: true,
      isMobile: browserName !== 'firefox',
      viewport: { width: 390, height: 844 },
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const page = await mobile.newPage();
      const readClipboard = await clipboardReader(page);
      const email = await startVault(page, browserName === 'chromium');
      const recovery = page.getByRole('region', { name: 'Save your 12 words', exact: true });
      const confirm = recovery.getByRole('button', { name: 'Confirm vault backup', exact: true });

      await expect(recovery.locator('[data-vault-recovery-words] li')).toHaveCount(12, { timeout: 20_000 });

      await recovery.getByRole('button', { name: 'Copy words', exact: true }).tap();

      await expect(recovery.getByRole('status')).toHaveText("They're still on your clipboard.");

      await expect(confirm).toBeDisabled();

      const words = await readClipboard();
      const wordCount = words.split(' ').length;

      expect(wordCount).toBe(12);

      await recovery.getByRole('checkbox', { name: 'I saved all 12 words', exact: true }).check();

      await confirm.tap();

      await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

      const note = 'Synthetic note recovered from the clipboard';

      await publishLedgerAccount(page, note);

      const workspace = page.url();

      await mobile.close();

      await peer.setViewportSize({ width: 390, height: 844 });

      await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await peer.getByLabel('Verification code', { exact: true }).fill(code);

      await expectLockedHome(peer);

      await peer.goto(workspace);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(peer);

      await peer
        .getByLabel('Your 12 words', { exact: true })
        .fill(`  ${words.toUpperCase().replaceAll(' ', '  \n\t')}  `);

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await peer.getByRole('button', { name: 'Recover with a PIN', exact: true }).click();

      const open = peer.getByRole('link', { name: 'View my Personal vault', exact: true });
      const resultCopy = peer.getByText('Your synced data is ready. Some pending changes may be missing.', {
        exact: true,
      });

      await expectVaultCopyFits(peer, resultCopy);

      await expectVaultCopyFits(peer, open);

      await open.click();

      await expectLedgerAccount(peer, note);
    } finally {
      await mobile.close();
    }
  },
);
