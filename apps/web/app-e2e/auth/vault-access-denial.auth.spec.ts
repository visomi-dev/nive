import type { Page } from '@playwright/test';
import {
  legacyVaultProduct,
  niveVaultProduct,
  vaultProductHeader,
  vaultProductProtocol,
  type VaultProduct,
} from '@visomi-stack/shared-db';

import { waitForAppShellPrefetch } from '../support/app-worker';

import {
  authClientHeaders,
  expect,
  requestPairingWithPin,
  signup,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import { createHousehold, householdHome, joinHousehold, removeHouseholdMember } from './support/household';
import {
  createLedgerAccount,
  ledgerAccount,
  openPersonal,
  personalTopic,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { disconnectBrowser } from './support/network-gate';
import { reserveNiveVault } from './support/vault-products';
import { confirmPin, directory, localPin, makeVault, pin } from './support/vault-recovery';

const accounts = '/app/en/personal/accounts';
const accountName = 'Synthetic retained account';

async function provisionPersonal(page: Page, product: VaultProduct) {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  const email = await signup(page);

  if (product === niveVaultProduct) {
    await reserveNiveVault(email);
  }

  return makeVault(page, product === niveVaultProduct ? 'Continue vault setup' : 'Set up my vault', accountName);
}

async function pairBrowser(owner: Page, peer: Page, url: string) {
  await owner.getByRole('link', { name: 'Link a device', exact: true }).click();

  await peer.goto(url);

  await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

  await localPin(peer).fill(pin);

  await confirmPin(peer).fill(pin);

  await requestPairingWithPin(peer);

  const code = peer.getByRole('status', { name: /^Pairing code, / });

  await expect(code).toHaveText(/^\d{4} \d{4}$/);

  await owner.getByRole('link', { name: 'Review request', exact: true }).click();

  const displayed = await code.innerText();

  await owner.getByLabel('Pairing code', { exact: true }).fill(displayed);

  await localPin(owner).fill(pin);

  await owner.getByRole('button', { name: 'Approve this device', exact: true }).click();

  await expect(owner.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible();

  await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

  await openPersonal(peer).click();

  await personalTopic(peer, 'accounts');
}

test.describe('installed Personal vault', () => {
  test.use({ serviceWorkers: 'allow' });

  for (const product of [legacyVaultProduct, niveVaultProduct]) {
    test(
      `prevents an offline reopen after a real Personal revocation for ${product}`,
      { tag: '@recovery' },
      async ({ page, browser, browserName, baseURL }) => {
        test.slow();

        const origin = await provisionPersonal(page, product);
        const storageState = await page.context().storageState();
        const context = await browser.newContext({
          storageState,
          serviceWorkers: 'allow',
          extraHTTPHeaders: authClientHeaders(),
        });

        try {
          const peer = await context.newPage();

          await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

          await waitForRequestWindow(45);

          await pairBrowser(page, peer, origin.url);

          await expect(ledgerAccount(peer, accountName)).toBeVisible();

          await waitForAppShellPrefetch(peer, 'en');

          await waitForRequestWindow(40);

          const devices = new URL(origin.url);

          devices.pathname = '/app/en/vault/devices';

          await page.goto(devices.href);

          await localPin(page).fill(pin);

          const remove = page.getByRole('button', { name: /^Another device .+ Remove$/ });

          await expect(remove).toBeVisible();

          // Reopen the retired browser after the other browser commits removal.
          await peer.goto('about:blank');

          await remove.click();

          await page.getByRole('button', { name: 'I no longer use it', exact: true }).click();

          await expect(remove).toHaveCount(0);

          const roster = peer.waitForResponse((response) => response.url().endsWith('/devices') && response.ok());

          await peer.goto(accounts);

          await localPin(peer).fill(pin);

          const response = await roster;

          expect(response.headers()[vaultProductHeader]).toBe(vaultProductProtocol);

          const scopeId = devices.searchParams.get('scopeId');

          await expect
            .poll(() =>
              peer.evaluate(
                (scope) =>
                  Object.keys(localStorage).some(
                    (key) => key.includes('revoked-personal-device') && key.endsWith(`:${scope}`),
                  ),
                scopeId,
              ),
            )
            .toBe(true);

          const reconnect = await disconnectBrowser(context, browserName, baseURL!);

          try {
            await peer.goto(accounts);

            await expect(peer).toHaveURL('/app/en/vault/offline');

            await expect(localPin(peer)).toHaveCount(0);

            await expect(ledgerAccount(peer, accountName)).toHaveCount(0);
          } finally {
            await reconnect();
          }
        } finally {
          await context.close();
        }
      },
    );
  }
});

test(
  'sets up a new Personal vault after another browser deletes the saved Nive vault',
  { tag: '@vault-setup' },
  async ({ page, browser }) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);
    const saved = await reserveNiveVault(email);
    const vault = await makeVault(page, 'Continue vault setup', accountName);

    await openPersonal(page).click();

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, accountName)).toBeVisible();

    const storageState = await page.context().storageState();
    const context = await browser.newContext({ storageState, extraHTTPHeaders: authClientHeaders() });

    try {
      const peer = await context.newPage();

      await waitForRequestWindow(32);

      await peer.goto(new URL(directory, vault.url).href);

      await peer.getByRole('link', { name: 'Delete vault', exact: true }).click();

      const row = peer.locator(`[data-vault-workspace="${saved.scopeId}"]`);

      await row.getByRole('link', { name: /^Personal vault/ }).click();

      const deleted = peer.waitForResponse(
        (response) => response.request().method() === 'DELETE' && response.url().endsWith(`/${saved.scopeId}`),
      );

      await peer.getByRole('button', { name: 'Permanently delete this vault', exact: true }).click();

      const response = await deleted;

      expect(response.ok()).toBe(true);
      expect(response.headers()[vaultProductHeader]).toBe(vaultProductProtocol);

      await expect(row).toHaveCount(0);

      await waitForRequestWindow(25);

      await page.goto('/app/en/personal');

      await setupPersonalVault(page, 'pin');

      await createLedgerAccount(page, 'Synthetic new account after deletion');

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await expect(ledgerAccount(page, accountName)).toHaveCount(0);
    } finally {
      await context.close();
    }
  },
);

test(
  'keeps Personal usable after the owner removes access to a Nive Household',
  { tag: '@household' },
  async ({ page, browser, baseURL }) => {
    test.slow();

    const owner = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    const family = await reserveNiveVault(owner, 'family');

    await householdHome(page);

    await createHousehold(page);

    const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const peer = await context.newPage();
      const email = await signup(peer);
      const name = 'Synthetic removed Household member';

      await peer.goto('/app/en/personal');

      await setupPersonalVault(peer, 'pin');

      await createLedgerAccount(peer, accountName);

      await waitForRequestWindow(40);

      await joinHousehold(page, peer, email, name);

      await waitForRequestWindow(30);

      await removeHouseholdMember(page, name);

      const scope = `/api/vault/tenants/${family.tenantId}/scopes/${family.scopeId}`;
      const denied = await peer.request.get(`${scope}/domains/private-resources/devices`);

      expect(denied.status()).toBe(403);
      expect(denied.headers()[vaultProductHeader]).toBe(vaultProductProtocol);

      await peer.goto(accounts);

      await localPin(peer).fill(pin);

      await expect(ledgerAccount(peer, accountName)).toBeVisible();
    } finally {
      await context.close();
    }
  },
);
