import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';
import {
  legacyVaultProduct,
  niveVaultProduct,
  vaultProductHeader,
  vaultProductProtocol,
  vaultWorkspacePageSchema,
  type VaultWorkspaceTarget,
} from '@visomi-stack/shared-db';

import { waitForAppShellPrefetch } from '../support/app-worker';

import {
  authClientHeaders,
  chooseRecoveryPin,
  completeAuthRequest,
  createAccountPasskey,
  expect,
  passwordStart,
  requestPairingWithPin,
  saveRecoveryWords,
  signup,
  startVaultRecovery,
  test,
  vaultUnlockUrl,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import { addExpense, createHousehold, householdHome, joinHousehold } from './support/household';
import {
  createLedgerAccount,
  expectLedgerAccount,
  ledgerAccount,
  openPersonal,
  personalTopic,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { openMoreOptions } from './support/more-options';
import { disconnectBrowser } from './support/network-gate';
import { enterResetPin, forgotPin, submitResetWords } from './support/pin-reset';
import { recoveryTextFixture, reserveNiveVault } from './support/vault-products';
import {
  beginVault,
  confirmPin,
  directory,
  holdRotationKeyWrite,
  localPin,
  makeVault,
  pin,
} from './support/vault-recovery';

function unlockAddress(page: Page, { tenantId, scopeId }: VaultWorkspaceTarget) {
  const address = new URL(directory, page.url());

  address.search = new URLSearchParams({ tenantId, scopeId, objectId: scopeId }).toString();

  return vaultUnlockUrl(address);
}

async function renameAccount(page: Page, name: string, updated: string) {
  await ledgerAccount(page, name)
    .getByRole('link', { name: new RegExp(name) })
    .click();

  const options = await openMoreOptions(page);
  const row = page.locator('app-personal-accounts li[tabindex="-1"]');

  await options.getByRole('button', { name: `Rename ${name}`, exact: true }).click();

  await row.getByLabel('Account name', { exact: true }).fill(updated);

  await row.getByRole('button', { name: 'Save name', exact: true }).click();

  await expect(page.getByRole('heading', { name: updated, exact: true })).toBeVisible();

  await expect(vaultSync(page)).toHaveText('Your data is synced');
}

test(
  'opens and edits a Nive vault, then reopens it by PIN without an extra product request',
  {
    tag: ['@vault-setup', '@vault-unlock', '@personal', '@sync'],
  },
  async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);
    const workspace = await reserveNiveVault(email);

    await beginVault(page, 'Continue vault setup');

    await saveRecoveryWords(page);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const discovery = await page.request.get('/api/vault/workspaces', {
      headers: { [vaultProductHeader]: vaultProductProtocol },
    });

    expect(discovery.ok()).toBe(true);
    const result: unknown = await discovery.json();

    expect(result).toMatchObject({ items: [{ ...workspace, product: niveVaultProduct }] });

    const name = 'Synthetic Nive account';
    const updated = 'Synthetic renamed Nive account';

    await openPersonal(page).click();

    await createLedgerAccount(page, name);

    await renameAccount(page, name, updated);

    const productRequests: string[] = [];

    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;

      if (path.startsWith('/api/vault/') && path.endsWith('/product')) {
        productRequests.push(path);
      }
    });

    await page.goto('/app/en/personal/accounts');

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, updated)).toBeVisible();

    expect(productRequests).toEqual([]);
  },
);

test(
  'pairs a second device with a Nive vault using its live membership roster',
  { tag: '@pairing' },
  async ({ page, browser }) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);

    await reserveNiveVault(email);

    const account = 'Synthetic paired Nive account';
    const vault = await makeVault(page, 'Continue vault setup', account);
    const storageState = await page.context().storageState();
    const device = await browser.newContext({ storageState, extraHTTPHeaders: authClientHeaders() });

    try {
      await waitForRequestWindow(43);

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();

      const peer = await device.newPage();

      await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await peer.goto(vault.url);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await requestPairingWithPin(peer);

      const code = peer.getByRole('status', { name: /^Pairing code, / });

      await expect(code).toHaveText(/^\d{4} \d{4}$/);

      await page.getByRole('link', { name: 'Review request', exact: true }).click();

      const pairingCode = await code.innerText();

      await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

      await localPin(page).fill(pin);

      await page.getByRole('button', { name: 'Approve this device', exact: true }).click();

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible();

      await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

      await expect(openPersonal(peer)).toBeVisible();

      await expectLedgerAccount(peer, account);
    } finally {
      await device.close();
    }
  },
);

const recoveryLayouts = ['words', 'printed TXT', 'unprinted TXT'] as const;

async function supplyRecovery(page: Page, scopeId: string, words: string, layout: (typeof recoveryLayouts)[number]) {
  if (layout === 'words') {
    await page.getByLabel('Your 12 words', { exact: true }).fill(words);

    return;
  }

  const backup = await recoveryTextFixture(scopeId, words, layout === 'printed TXT');

  await page.getByRole('button', { name: 'I have a recovery file', exact: true }).click();

  await page.getByLabel('Recovery file (.txt)', { exact: true }).setInputFiles(backup.file);

  await page.getByLabel('Six words from your backup', { exact: true }).fill(backup.passphrase);
}

for (const layout of recoveryLayouts) {
  test(`recovers a Nive vault with ${layout}`, { tag: '@recovery' }, async ({ page, browser, baseURL }) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);
    const workspace = await reserveNiveVault(email);
    const account = 'Synthetic restored Nive account';
    const vault = await makeVault(page, 'Continue vault setup', account);
    const fresh = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      await waitForRequestWindow(40);

      const peer = await fresh.newPage();

      await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await completeAuthRequest(peer, 'password/verify', () =>
        peer.getByLabel('Verification code', { exact: true }).fill(code),
      );

      await peer.goto(vault.url);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(peer);

      await supplyRecovery(peer, workspace.scopeId, vault.passphrase, layout);

      await chooseRecoveryPin(peer);

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await peer.getByRole('button', { name: 'Recover with a PIN', exact: true }).click();

      const open = peer.getByRole('link', { name: 'View my Personal vault', exact: true });

      await expect(open).toHaveAttribute('href', /^\/app\/en\/vault(?:[?#]|$)/, { timeout: 30_000 });

      await expect(
        peer.getByText('Your synced data is ready. Some pending changes may be missing.', { exact: true }),
      ).toBeVisible();

      await open.click();

      await expect(openPersonal(peer)).toBeVisible();

      await expectLedgerAccount(peer, account);
    } finally {
      await fresh.close();
    }
  });
}

async function resetNivePin(page: Page, account: string) {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  const email = await signup(page);

  const workspace = await reserveNiveVault(email);

  const vault = await makeVault(page, 'Continue vault setup', account);
  const unlock = unlockAddress(page, workspace);

  await waitForRequestWindow(42);

  await page.goto(unlock);

  await forgotPin(page).click();

  await submitResetWords(page, vault.passphrase, email);

  await enterResetPin(page, '371054');

  // Saving the new PIN derives two keys, which takes close to five seconds on a busy runner.
  await expect(page.getByText('Your new PIN is ready.', { exact: true })).toBeVisible({ timeout: 20_000 });

  return unlock;
}

test('resets a Nive PIN using its recovery words', { tag: ['@recovery', '@vault-unlock'] }, async ({ page }) => {
  test.slow();

  const account = 'Synthetic account before resetting a Nive PIN';
  const unlock = await resetNivePin(page, account);

  await page.goto(unlock);

  await localPin(page).fill('371054');

  await expect(openPersonal(page)).toBeVisible();

  await expectLedgerAccount(page, account);
});

test(
  'keeps Personal open during PIN retirement rotation',
  { tag: ['@recovery', '@vault-unlock'] },
  async ({ page }) => {
    test.slow();

    const account = 'Synthetic account during PIN retirement';
    const revoke = '**/domains/private-resources/devices/revoke';

    // Leave retirement for the fresh unlock so the reset confirmation page cannot finish it first.
    await page.route(revoke, (route) => route.abort());

    const unlock = await resetNivePin(page, account);

    await page.goto(unlock);

    await holdRotationKeyWrite(page);

    await page.unroute(revoke);

    try {
      const [rotation] = await Promise.all([
        page.waitForResponse((response) => response.url().endsWith('/devices/rotate')),
        localPin(page).fill('371054'),
      ]);

      expect(rotation.ok()).toBe(true);

      await expect(page.locator('html')).toHaveAttribute('data-rotation-key-stored', 'true', { timeout: 20_000 });

      await openPersonal(page).click();

      await expect(page).toHaveURL(/\/personal(?:[?#]|$)/);
    } finally {
      await page.evaluate(() => window.dispatchEvent(new Event('test-complete-rotation-key-write')));
    }

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, account)).toBeVisible();
  },
);

test(
  'joins and edits a Nive Household while its owner keeps a legacy Personal vault',
  { tag: ['@household', '@personal'] },
  async ({ page, browser, baseURL }) => {
    test.slow();

    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    const family = await reserveNiveVault(email, 'family');

    await householdHome(page);

    await createHousehold(page);

    const directoryResponse = await page.request.get('/api/vault/workspaces', {
      headers: { [vaultProductHeader]: vaultProductProtocol },
    });
    const raw: unknown = await directoryResponse.json();
    const workspaces = vaultWorkspacePageSchema.parse(raw);

    expect(workspaces.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'personal', product: legacyVaultProduct }),
        expect.objectContaining({ ...family, kind: 'family' }),
      ]),
    );

    const recipient = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

    try {
      const peer = await recipient.newPage();
      const invited = await signup(peer);

      await joinHousehold(page, peer, invited, 'Synthetic Nive invitee');

      await addExpense(peer, 'Synthetic expense by Nive Household member');
    } finally {
      await recipient.close();
    }
  },
);

async function openWithAccountPasskey(page: Page, setupLabel: string) {
  await page.goto(directory);

  await page.getByRole('button', { name: setupLabel, exact: true }).click();

  await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();
}

async function verifySharedPasskey(page: Page, passkey: Awaited<ReturnType<typeof virtualPasskey>> | undefined) {
  if (!passkey) {
    return;
  }

  await openWithAccountPasskey(page, 'Create another vault');

  await saveRecoveryWords(page);

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  const response = await page.request.get('/api/vault/workspaces', {
    headers: { [vaultProductHeader]: vaultProductProtocol },
  });
  const raw: unknown = await response.json();
  const workspaces = vaultWorkspacePageSchema.parse(raw);
  const legacy = workspaces.items.find((item) => item.product === legacyVaultProduct);

  expect(legacy).toBeDefined();

  await page.goto(unlockAddress(page, legacy!));

  await page.getByRole('button', { name: 'Use a passkey', exact: true }).click();

  await expect(openPersonal(page)).toBeVisible();

  await expect(passkey.credentialIds()).resolves.toHaveLength(1);
}

async function browserUnlock(page: Page, browserName: string) {
  const passkey = await (browserName === 'chromium' ? virtualPasskey(page) : undefined);
  const email = await signup(page);

  if (passkey) {
    await createAccountPasskey(page, email);
  }

  const workspace = await reserveNiveVault(email);
  const address = unlockAddress(page, workspace);

  if (!passkey) {
    await beginVault(page, 'Continue vault setup');

    return { address, passkey, unlock: () => localPin(page).fill(pin) };
  }

  await openWithAccountPasskey(page, 'Continue vault setup');

  const unlock = async () => {
    await page.getByRole('button', { name: 'Use a passkey', exact: true }).click();

    await expect(passkey.credentialIds()).resolves.toHaveLength(1);
  };

  return { address, passkey, unlock };
}

test(
  'opens a Nive vault with the available browser unlock method',
  { tag: '@unlock-methods' },
  async ({ page, browserName }) => {
    const { address, passkey, unlock } = await browserUnlock(page, browserName);

    await saveRecoveryWords(page);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.goto(address);

    await unlock();

    await expect(openPersonal(page)).toBeVisible();

    await verifySharedPasskey(page, passkey);
  },
);

test.describe('installed app', () => {
  test.use({ serviceWorkers: 'allow' });

  test(
    'reopens a saved Nive Personal vault offline after a cold reload',
    { tag: ['@vault-unlock', '@personal', '@sync'] },
    async ({ page, context, browserName, baseURL }) => {
      await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      const email = await signup(page);

      await reserveNiveVault(email);

      await beginVault(page, 'Continue vault setup');

      await saveRecoveryWords(page);

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await openPersonal(page).click();

      const account = 'Synthetic Nive account cached offline';

      await createLedgerAccount(page, account);

      await waitForAppShellPrefetch(page, 'en');

      const reconnect = await disconnectBrowser(context, browserName, baseURL!);

      try {
        await page.reload();

        await localPin(page).fill(pin);

        await expect(ledgerAccount(page, account)).toBeVisible();
      } finally {
        await reconnect();
      }
    },
  );
});
