import type { Page } from '@playwright/test';

import { expectLedgerAccount, publishLedgerAccount } from './support/ledger';
import {
  authClientHeaders,
  expect,
  openAccount,
  passkeySignup,
  saveRecoveryWords,
  signup,
  test,
  virtualPasskey,
} from './support/fixtures';

const pin = '048261';
const sectionTitle = 'Ways to unlock your vault';
const localPin = 'Local unlock PIN';
const synced = 'Your data is synced';

async function fillPin(page: Page) {
  await page.getByLabel(localPin, { exact: true }).fill(pin);

  await page.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);
}

async function lockAndReload(page: Page) {
  const account = await openAccount(page);

  await account.getByRole('button', { name: 'Lock vault', exact: true }).click();

  const locked = page.getByRole('region', { name: 'Unlock your vault', exact: true });

  await expect(locked).toBeVisible();

  await page.reload();

  await expect(locked.getByRole('button', { name: 'Use a passkey', exact: true })).toBeEnabled();

  await expect(locked.getByLabel(localPin, { exact: true })).toHaveCount(0);

  await expect(locked.getByRole('button', { name: 'Use a PIN instead', exact: true })).toBeVisible();
}

async function selectPin(page: Page) {
  const select = page.getByRole('button', { name: 'Use a PIN instead', exact: true });

  const choosing = await select.isVisible();

  if (choosing) {
    await select.click();
  }

  await expect(
    page.getByText('A PIN is easier to guess than a fingerprint. Use one only if your device has no other option.'),
  ).toBeVisible();
}

async function unlock(page: Page, usePin: boolean) {
  if (usePin) {
    await selectPin(page);

    await page.getByLabel(localPin, { exact: true }).fill(pin);
  } else {
    await page.getByRole('button', { name: 'Use a passkey', exact: true }).click();
  }
}

async function setUpVault(page: Page, pinPrimary: boolean) {
  if (pinPrimary) {
    await signup(page);
  } else {
    await passkeySignup(page);
  }

  await page.goto('/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (pinPrimary) {
    await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

    await fillPin(page);

    await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Set up with a passkey', exact: true }).click();
  }

  await saveRecoveryWords(page);

  await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText(synced);
}

async function addAlternate(page: Page, pinPrimary: boolean) {
  const methods = page.getByRole('region', { name: sectionTitle, exact: true });

  if (pinPrimary) {
    await methods.getByRole('button', { name: 'Add a passkey', exact: true }).click();
  } else {
    await methods.getByText('Add a PIN', { exact: true }).click();

    await expect(methods.getByText(/A PIN is easier to guess than a passkey/)).toBeVisible();

    await fillPin(page);

    const confirm = methods.getByRole('button', { name: 'Confirm and add PIN', exact: true });

    await expect(confirm).toBeDisabled();

    await methods.getByRole('checkbox', { name: 'I understand and want to add a PIN.', exact: true }).check();

    await confirm.click();
  }
}

async function verifyAlternateRetry(page: Page, pinPrimary: boolean) {
  if (pinPrimary) {
    return;
  }

  await selectPin(page);

  await page.getByLabel(localPin, { exact: true }).fill('999999');

  await expect(page.getByRole('status').filter({ hasText: 'That PIN didn’t unlock the vault.' })).toBeVisible();

  await expect(page.getByRole('button', { name: 'Use a passkey', exact: true })).toBeEnabled();
}

for (const primary of ['PIN', 'passkey']) {
  test(
    `adds the alternate to a ${primary} vault and syncs with either method`,
    { tag: '@unlock-methods' },
    async ({ page, browser, browserName }) => {
      // eslint-disable-next-line playwright/no-skipped-test
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');
      test.slow();

      await virtualPasskey(page);

      const pinPrimary = primary === 'PIN';

      await setUpVault(page, pinPrimary);

      const workspace = page.url();
      const original = 'Synthetic note before enrollment';
      const alternateEdit = 'Synthetic edit with the alternate';
      const primaryEdit = 'Synthetic edit with the primary';

      await publishLedgerAccount(page, original);

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();

      const methods = page.getByRole('region', { name: sectionTitle, exact: true });

      await addAlternate(page, pinPrimary);

      await expect(methods.getByRole('status')).toHaveText(
        'You can now open your vault with this method in this browser.',
      );

      await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

      await expectLedgerAccount(page, original);

      await lockAndReload(page);

      // Keep each phase within the gateway's per-address budget.
      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await verifyAlternateRetry(page, pinPrimary);

      await unlock(page, !pinPrimary);

      await expectLedgerAccount(page, original);

      await publishLedgerAccount(page, alternateEdit);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await page.getByText('Manage vault backup', { exact: true }).click();

      const recoverySetup = page.getByRole('button', { name: 'Set up a vault backup', exact: true });

      await expect(recoverySetup).toBeEnabled();

      await recoverySetup.press('Enter');

      const prompt = `Lock the vault and unlock with your primary ${primary} to continue.`;

      await expect(page.getByRole('status').filter({ hasText: prompt })).toBeVisible();

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();

      await expect(
        page
          .getByRole('status')
          .filter({ hasText: `Lock the vault and unlock with your primary ${primary} to continue.` }),
      ).toBeVisible();

      await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

      await expectLedgerAccount(page, alternateEdit);

      await lockAndReload(page);

      await unlock(page, pinPrimary);

      await expectLedgerAccount(page, alternateEdit);

      await publishLedgerAccount(page, primaryEdit);

      const storageState = await page.context().storageState();
      const peer = await browser.newContext({ extraHTTPHeaders: authClientHeaders(), storageState });

      try {
        const other = await peer.newPage();

        await other.goto(workspace);

        await other.getByRole('link', { name: 'Link a device', exact: true }).click();

        await expect(other.getByRole('heading', { name: 'Vault devices', exact: true })).toBeVisible();

        await expect(other.getByRole('region', { name: sectionTitle, exact: true })).toHaveCount(0);
      } finally {
        await peer.close();
      }
    },
  );
}

test('reports vault discovery failure and retries the directory request', { tag: '@vault-setup' }, async ({ page }) => {
  await signup(page);

  await page.route('**/api/vault/workspaces?includeDeleting=true', (route) => route.fulfill({ status: 503 }), {
    times: 1,
  });

  await page.goto('/en/vault');

  const alert = page.getByRole('alert').filter({ hasText: "Couldn't load your vaults" });

  await expect(alert).toBeVisible();

  await expect(page.getByText('Private storage is unavailable', { exact: false })).toHaveCount(0);

  await page.getByRole('button', { name: 'Reload your vaults' }).click();

  await expect(page.getByRole('button', { name: 'Set up my vault' })).toBeVisible();

  await expect(alert).toHaveCount(0);
});
