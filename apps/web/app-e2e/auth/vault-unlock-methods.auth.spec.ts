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
const localPin = 'Your PIN';
const synced = 'Your data is synced';

async function fillPin(page: Page) {
  await page.getByLabel(localPin, { exact: true }).fill(pin);

  await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);
}

async function lockAndReload(page: Page) {
  const account = await openAccount(page);

  await account.getByRole('button', { name: 'Lock vault', exact: true }).click();

  const locked = page.getByRole('region', { name: 'Unlock your vault', exact: true });

  await expect(locked).toBeVisible();

  await page.reload();

  await expect(locked.getByRole('button', { name: 'Use a passkey', exact: true })).toBeEnabled();

  await expect(locked.getByLabel(localPin, { exact: true })).toHaveCount(0);

  await expect(locked.getByRole('button', { name: 'Use a PIN', exact: true })).toBeVisible();
}

async function selectPin(page: Page) {
  const select = page.getByRole('button', { name: 'Use a PIN', exact: true });

  const choosing = await select.isVisible();

  if (choosing) {
    await select.click();
  }

  await expect(page.getByLabel(localPin, { exact: true })).toBeVisible();

  await expect(page.getByText(/easier to guess than/)).toHaveCount(0);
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
    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await fillPin(page);

    await page.getByRole('button', { name: 'Create PIN', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();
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

    await expect(methods.locator('#vault-pin-protection-warning')).toContainText(
      'A PIN is easier to guess than a passkey.',
    );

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

  const input = page.getByLabel(localPin, { exact: true });
  const retry = page.locator('#vault-pin-error');

  await expect(retry).toHaveText('That PIN didn’t unlock the vault. Try again or use your passkey.', {
    timeout: 20_000,
  });

  await expect(retry).toBeVisible();

  await expect(input).toHaveAttribute('aria-describedby', /(?:^| )vault-pin-error(?: |$)/);

  await expect(input).toHaveAttribute('aria-invalid', 'true');

  await expect(page.getByRole('link', { name: 'I forgot my PIN', exact: true })).toHaveAttribute(
    'href',
    /vault\/pairing.*#forgot-pin$/,
  );

  await expect(page.getByRole('button', { name: 'Use a passkey', exact: true })).toBeEnabled();
}

test('explains recovery after a forgotten PIN', { tag: '@unlock-methods' }, async ({ page }) => {
  await setUpVault(page, true);

  await page.goto('/en/vault?open=personal');

  const field = page.getByLabel(localPin, { exact: true });

  await expect(field).toBeEnabled({ timeout: 20_000 });

  await field.fill('999999');

  await expect(page.locator('#vault-pin-error')).toBeVisible({ timeout: 20_000 });

  await expect(field).toHaveAttribute('aria-describedby', /(?:^| )vault-pin-error(?: |$)/);

  await page.getByRole('link', { name: 'I forgot my PIN', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Recover your vault', exact: true })).toBeVisible();

  await expect(
    page.getByText('Open Nive in another browser or on another device and recover your vault with your 12 words.', {
      exact: true,
    }),
  ).toBeVisible();
});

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

  await expect(page.getByText('We couldn’t open your vault.', { exact: false })).toHaveCount(0);

  await page.getByRole('button', { name: 'Reload your vaults' }).click();

  await expect(page.getByRole('button', { name: 'Set up my vault' })).toBeVisible();

  await expect(alert).toHaveCount(0);
});
