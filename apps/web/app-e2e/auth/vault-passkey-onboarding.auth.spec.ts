import type { Page } from '@playwright/test';

import {
  continueAfterSignup,
  expect,
  logout,
  passkeySignup,
  saveRecoveryKey,
  test,
  verifyPasskeySignup,
  virtualPasskey,
} from './support/fixtures';
import { openPersonal } from './support/ledger';

const offer = 'One more tap to protect your data';
const pin = '468012';

async function setUpPin(page: Page) {
  await page.goto('/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

  await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

  await page.getByLabel('Confirm your new PIN', { exact: true }).fill(pin);

  await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();

  await saveRecoveryKey(page);

  await expect(openPersonal(page)).toBeVisible();
}

test(
  'registers both passkeys, chains sign-in and opens an idle-locked vault without a second account sign-in',
  { tag: ['@sign-up', '@sign-in', '@vault-setup', '@vault-unlock'] },
  async ({ page, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Only the Chromium authenticator exposes PRF.
    test.skip(browserName !== 'chromium', 'Requires a virtual authenticator with PRF');
    const { credentialIds } = await virtualPasskey(page);

    await verifyPasskeySignup(page);

    await expect(page.getByRole('heading', { name: offer })).toBeVisible();

    await expect(page.getByText('Step 3 of 3', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Create vault passkey', exact: true }).click();

    await continueAfterSignup(page);

    const vaultKeys = await credentialIds('vault.nive.localhost');

    const accountKeys = await credentialIds('nive.localhost');

    expect(accountKeys).toHaveLength(1);
    expect(vaultKeys).toHaveLength(1);

    await page.goto('/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await page.getByRole('button', { name: 'Set up with a passkey', exact: true }).click();

    await saveRecoveryKey(page);

    await expect(openPersonal(page)).toBeVisible();

    const retainedKeys = await credentialIds('vault.nive.localhost');

    expect(retainedKeys).toEqual(vaultKeys);

    await logout(page);

    const documents: string[] = [];
    let accountAssertions = 0;
    let vaultAssertions = 0;

    page.on('request', (request) => {
      const { pathname } = new URL(request.url());

      if (request.isNavigationRequest()) {
        documents.push(pathname);
      } else if (pathname === '/auth/passkeys/authentication/verify') {
        accountAssertions++;
      } else if (pathname === '/api/vault/unlock-passkeys/authentication/verify') {
        vaultAssertions++;
      }
    });

    await page.addInitScript(() => {
      if (location.hostname !== 'vault.nive.localhost') {
        return;
      }

      const get = navigator.credentials.get.bind(navigator.credentials);

      navigator.credentials.get = async () => {
        navigator.credentials.get = get;
        document.documentElement.dataset['automaticUnlockDenied'] = 'true';

        throw new DOMException('Synthetic user activation requirement', 'NotAllowedError');
      };
    });

    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

    await expect(page.locator('html')).toHaveAttribute('data-automatic-unlock-denied', 'true');

    const unlock = page.getByRole('button', { name: 'Use a passkey', exact: true });

    await expect(unlock).toBeEnabled();

    expect(documents.filter((path) => !path.startsWith('/handoff/'))).toEqual(['/en/vault']);

    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);

      navigator.credentials.get = async () => {
        navigator.credentials.get = get;

        throw new DOMException('Synthetic cancellation', 'NotAllowedError');
      };
    });

    await unlock.click();

    await expect(unlock).toBeEnabled();

    expect(vaultAssertions).toBe(0);

    await page.clock.install();

    await unlock.click();

    await expect(openPersonal(page)).toBeVisible();

    const workspace = page.url();

    await openPersonal(page).click();

    await expect(page.getByRole('button', { name: 'Lock vault', exact: true })).toBeVisible();

    await page.goBack();

    await expect(page).toHaveURL(workspace);

    await expect(openPersonal(page)).toBeVisible();

    expect([accountAssertions, vaultAssertions]).toEqual([1, 1]);

    await page.clock.fastForward(5 * 60_000 + 1);

    await expect(unlock).toBeEnabled();

    await unlock.click();

    await expect(openPersonal(page)).toBeVisible();

    expect([accountAssertions, vaultAssertions]).toEqual([1, 2]);
  },
);

async function cancelVaultPasskeyCreation(page: Page): Promise<void> {
  await page.evaluate(() => {
    navigator.credentials.create = () => Promise.reject(new DOMException('Synthetic cancellation', 'NotAllowedError'));
  });
}

const signupFallbacks = [
  { fallback: 'cancelled', button: 'Create vault passkey', prepare: cancelVaultPasskeyCreation },
  { fallback: 'unsupported', button: 'Create vault passkey', prepare: undefined },
  { fallback: 'skipped', button: 'Skip for now', prepare: undefined },
] as const;

for (const { fallback, button, prepare } of signupFallbacks) {
  test(
    `continues sign-up with a PIN when vault passkey enrollment is ${fallback}`,
    { tag: ['@sign-up', '@vault-setup'] },
    async ({ page, context }) => {
      // Playwright's virtual authenticator implements account WebAuthn on every engine and omits PRF.
      await context.credentials.install();

      await verifyPasskeySignup(page);

      await expect(page.getByRole('heading', { name: offer })).toBeVisible();

      await prepare?.(page);

      await page.getByRole('button', { name: button, exact: true }).click();

      await continueAfterSignup(page);

      await setUpPin(page);
    },
  );
}

test(
  'chains account passkey sign-in directly to the vault’s PIN fallback',
  { tag: ['@sign-in', '@vault-unlock'] },
  async ({ page, context }) => {
    await context.credentials.install();

    await passkeySignup(page);

    await setUpPin(page);

    await logout(page);

    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

    await expect(page).toHaveURL(/\/en\/vault\/unlock\?/, { timeout: 15_000 });

    await expect(page.getByRole('heading', { name: 'Open your vault', exact: true })).toBeVisible();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

    await expect(openPersonal(page)).toBeVisible();
  },
);
