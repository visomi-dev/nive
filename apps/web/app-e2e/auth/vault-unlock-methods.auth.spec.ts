import type { Page } from '@playwright/test';

import { expectLedgerAccount, publishLedgerAccount } from './support/ledger';
import {
  authClientHeaders,
  expect,
  expireAuthentication,
  openVaultSecurity,
  createAccountPasskey,
  saveRecoveryWords,
  signup,
  test,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import { expectStackedActions } from './support/action-layout';
import { addExpense, createHousehold, householdSettings, householdPin, openHousehold } from './support/household';
import { enterResetPin, forgotPin, submitResetWords, verifyResetAccount } from './support/pin-reset';

const pin = '048261';
const sectionTitle = 'Ways to unlock your vault';
const localPin = 'Your PIN';
const synced = 'Your data is synced';

async function fillPin(page: Page) {
  await page.getByLabel(localPin, { exact: true }).fill(pin);

  await page.getByLabel('Repeat your PIN', { exact: true }).fill(pin);
}

async function lockAndReload(page: Page) {
  const workspace = page.url();
  const account = await openVaultSecurity(page);

  await account.getByRole('button', { name: 'Lock now', exact: true }).click();

  const locked = page.getByRole('region', { name: 'Unlock your vault', exact: true });

  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();

  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toHaveCount(0);

  await page.goto(workspace);

  await expect(locked.getByRole('button', { name: 'Use a passkey', exact: true })).toBeEnabled();

  await expect(locked.getByLabel(localPin, { exact: true })).toHaveCount(0);

  await expectStackedActions([
    locked.getByRole('button', { name: 'Use a passkey', exact: true }),
    locked.getByRole('button', { name: 'Use a PIN', exact: true }),
  ]);
}

async function selectPin(page: Page) {
  const select = page.getByRole('button', { name: 'Use a PIN', exact: true });

  const field = page.getByLabel(localPin, { exact: true });

  await expect(select.or(field)).toBeVisible({ timeout: 20_000 });

  const choosing = await select.isVisible();

  if (choosing) {
    await select.click();
  }

  await expect(field).toBeVisible({ timeout: 20_000 });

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
  const email = await signup(page);

  if (!pinPrimary) {
    await createAccountPasskey(page, email);
  }

  await page.goto('/app/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (pinPrimary) {
    await page.getByRole('button', { name: /^Use a PIN$/ }).click();

    await fillPin(page);

    await page.getByRole('button', { name: 'Create PIN', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();
  }

  const words = await saveRecoveryWords(page);

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText(synced);

  return { email, words };
}

async function addAlternate(page: Page, pinPrimary: boolean, email?: string) {
  const methods = page.getByRole('region', { name: sectionTitle, exact: true });

  if (pinPrimary) {
    if (email) {
      await methods.getByRole('button', { name: 'Add a passkey', exact: true }).click();

      const create = methods.getByRole('link', { name: 'Create my passkey', exact: true });

      await expect(create).toBeVisible();

      const workspace = new URL(page.url());
      const target = workspace.pathname.replace(/^\/app\/en/, '') + workspace.search + workspace.hash;

      await create.click();

      await expect(page).toHaveURL((url) => url.searchParams.get('returnTo') === target);

      await createAccountPasskey(page, email, target);

      const addPasskey = methods.getByRole('button', { name: 'Add a passkey', exact: true });
      const unlockLink = page.getByRole('link', { name: 'Unlock your vault', exact: true });

      await expect(addPasskey.or(unlockLink).first()).toBeVisible();

      const locked = await unlockLink.isVisible();

      if (locked) {
        await unlockLink.click();

        await unlock(page, true);

        await page.getByRole('link', { name: 'Link a device', exact: true }).click();
      }
    }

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

test(
  'verifies before asking for words, then changes a forgotten PIN and retires the old device',
  { tag: ['@unlock-methods', '@recovery'] },
  async ({ page }) => {
    test.slow();

    const { email, words } = await setUpVault(page, true);
    const workspace = page.url();
    const original = 'Synthetic account before changing PIN';

    await publishLedgerAccount(page, original);

    await page.getByRole('link', { name: 'Devices', exact: true }).click();

    const devices = page.url();
    const oldDevice = await page.getByRole('listitem').filter({ hasText: 'This device' }).getAttribute('id');
    const newPin = '372658';

    expect(oldDevice).toMatch(/^vault-member-/);

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await waitForRequestWindow();

    await page.reload();

    await expect(forgotPin(page)).toBeVisible({ timeout: 20_000 });

    let copiesRequested = 0;

    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/recovery-copies')) {
        copiesRequested++;
      }
    });

    await forgotPin(page).click();

    await expect(page.getByRole('heading', { name: 'Confirm it’s you', exact: true })).toBeVisible();

    await expect(page.getByLabel('Your 12 words', { exact: true })).toHaveCount(0);

    expect(copiesRequested).toBe(0);

    await verifyResetAccount(page, email);

    await submitResetWords(page, words);

    expect(copiesRequested).toBe(1);

    const rotation = page.waitForResponse('**/devices/rotate', { timeout: 20_000 });

    await enterResetPin(page, newPin);

    const rotated = await rotation;

    expect(rotated.ok()).toBe(true);

    await expect(rotated.json()).resolves.toMatchObject({ phase: 'ready' });

    await expect(page.getByRole('status').filter({ hasText: 'Your new PIN is ready.' })).toBeVisible({
      timeout: 20_000,
    });

    await expect(page).toHaveURL(devices);

    await expect(page.locator(`[id="${oldDevice}"]`)).toHaveCount(0, { timeout: 20_000 });

    await expect(page.locator('#vault-finish-securing')).toHaveCount(0, { timeout: 20_000 });

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText(synced, { timeout: 20_000 });

    await page.goto(workspace);

    await page.getByLabel(localPin, { exact: true }).fill(newPin);

    await expectLedgerAccount(page, original, { timeout: 20_000 });

    await waitForRequestWindow(22);

    await page.reload();

    await selectPin(page);

    const field = page.getByLabel(localPin, { exact: true });

    await field.fill(pin);

    await expect(page.locator('#vault-pin-error')).toBeVisible({ timeout: 20_000 });

    await field.fill(newPin);

    await expectLedgerAccount(page, original, { timeout: 20_000 });
  },
);

test(
  'starts the reset with words after reload and recognizes the current PIN',
  { tag: ['@unlock-methods', '@recovery'] },
  async ({ page }) => {
    test.slow();
    const { words, email } = await setUpVault(page, true);

    await page.reload();

    await forgotPin(page).click();

    await submitResetWords(page, words, email);

    await expect(page.getByLabel('New PIN', { exact: true })).toBeVisible({ timeout: 20_000 });

    await page.reload();

    await expect(page.getByLabel('Your 12 words', { exact: true })).toHaveValue('');

    await expect(page.getByLabel('New PIN', { exact: true })).toHaveCount(0);

    await submitResetWords(page, words.split(' ').reverse().join(' '));

    await expect(
      page.getByText('We couldn’t use those words. Check the order and spelling, then try again.'),
    ).toBeVisible({ timeout: 20_000 });

    await submitResetWords(page, words);

    await enterResetPin(page, pin);

    await expect(page.getByRole('heading', { name: 'That’s already your PIN.' })).toBeFocused({ timeout: 20_000 });

    await page.getByRole('button', { name: 'Unlock with PIN', exact: true }).click();

    await expect(page.getByRole('link', { name: 'Open personal finances', exact: true })).toBeVisible({
      timeout: 20_000,
    });
  },
);

for (const primary of ['PIN', 'passkey']) {
  test(
    `adds the alternate to a ${primary} vault and syncs with either method`,
    { tag: '@unlock-methods' },
    async ({ page, browser, browserName }) => {
      // eslint-disable-next-line playwright/no-skipped-test
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');
      test.slow();

      const { credentialIds } = await virtualPasskey(page);

      const pinPrimary = primary === 'PIN';

      const { email } = await setUpVault(page, pinPrimary);

      const workspace = page.url();
      const original = 'Synthetic note before enrollment';
      const alternateEdit = 'Synthetic edit with the alternate';
      const primaryEdit = 'Synthetic edit with the primary';

      // The address can change between phases. Each phase also shares the account's vault window.
      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(20);

      await publishLedgerAccount(page, original);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(30);

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();

      const methods = page.getByRole('region', { name: sectionTitle, exact: true });

      await addAlternate(page, pinPrimary, email);

      await expect(credentialIds()).resolves.toHaveLength(1);

      await expect(methods.getByRole('status')).toHaveText(
        'You can now open your vault with this method in this browser.',
      );

      await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

      await expectLedgerAccount(page, original);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(24);

      await lockAndReload(page);

      await verifyAlternateRetry(page, pinPrimary);

      await unlock(page, !pinPrimary);

      await expectLedgerAccount(page, original);

      await publishLedgerAccount(page, alternateEdit);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(20);

      await page.getByRole('link', { name: 'Your 12 words', exact: true }).click();

      await page.getByRole('button', { name: 'Set up another backup', exact: true }).click();

      const recoverySetup = page.getByRole('button', { name: 'Set up a vault backup', exact: true });

      await expect(recoverySetup).toBeEnabled();

      await recoverySetup.press('Enter');

      const prompt = `Lock the vault and unlock with your primary ${primary} to continue.`;

      await expect(page.getByRole('status').filter({ hasText: prompt })).toBeVisible();

      await page.goBack();

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();

      await expect(
        page
          .getByRole('status')
          .filter({ hasText: `Lock the vault and unlock with your primary ${primary} to continue.` }),
      ).toBeVisible();

      await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

      await expectLedgerAccount(page, alternateEdit);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await waitForRequestWindow(24);

      await lockAndReload(page);

      await unlock(page, pinPrimary);

      await expectLedgerAccount(page, alternateEdit);

      await publishLedgerAccount(page, primaryEdit);

      await waitForRequestWindow(12);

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

  await page.goto('/app/en/vault');

  const alert = page.getByRole('alert').filter({ hasText: "Couldn't load your vaults" });

  await expect(alert).toBeVisible();

  await expect(page.getByText('We couldn’t open your vault.', { exact: false })).toHaveCount(0);

  await page.getByRole('button', { name: 'Reload your vaults' }).click();

  await expect(page.getByRole('button', { name: 'Set up my vault' })).toBeVisible();

  await expect(alert).toHaveCount(0);
});

for (const primary of ['PIN', 'passkey']) {
  test(
    `a ${primary}-primary vault offers its passkey before resetting the PIN`,
    { tag: ['@unlock-methods', '@recovery'] },
    async ({ page, browserName }) => {
      // eslint-disable-next-line playwright/no-skipped-test
      test.skip(browserName !== 'chromium', 'Requires Chromium virtual WebAuthn PRF');
      test.slow();

      const { credentialIds } = await virtualPasskey(page);

      const pinPrimary = primary === 'PIN';
      const { words, email } = await setUpVault(page, pinPrimary);
      const workspace = page.url();

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();

      await addAlternate(page, pinPrimary, email);

      await expect(credentialIds()).resolves.toHaveLength(1);

      await expect(page.getByText('You can now open your vault with this method in this browser.')).toBeVisible();

      await page.goto(workspace);

      await selectPin(page);

      await forgotPin(page).click();

      await page.getByRole('button', { name: 'Use a passkey', exact: true }).click();

      await expect(page.getByRole('link', { name: 'Open personal finances', exact: true })).toBeVisible({
        timeout: 20_000,
      });

      await page.goto(workspace);

      await selectPin(page);

      await forgotPin(page).click();

      await submitResetWords(page, words, email);

      await enterResetPin(page, '372658');

      await expect(credentialIds()).resolves.toHaveLength(1);

      await expect(page.getByText('You’ll need to add your passkey to this vault again in this browser.')).toBeVisible({
        timeout: 20_000,
      });

      await page.getByRole('link', { name: 'Add a passkey', exact: true }).click();

      await expect(page.getByRole('heading', { name: sectionTitle })).toBeVisible({ timeout: 20_000 });

      await expect(page.getByText('You’ll need to add your passkey to this vault again in this browser.')).toHaveCount(
        0,
      );
    },
  );
}

test(
  'a second tab cannot change a PIN from an older recovery step',
  { tag: ['@unlock-methods', '@recovery'] },
  async ({ page, context }) => {
    test.slow();

    const { words, email } = await setUpVault(page, true);
    const workspace = page.url();

    await page.goto(workspace);

    await forgotPin(page).click();

    await expect(page).toHaveURL(/#forgot-pin$/);

    const reset = page.url();

    await submitResetWords(page, words, email);

    await expect(page.getByLabel('New PIN', { exact: true })).toBeVisible({ timeout: 20_000 });

    const peer = await context.newPage();

    await peer.goto(reset);

    await submitResetWords(peer, words);

    await expect(peer.getByLabel('New PIN', { exact: true })).toBeVisible({ timeout: 20_000 });

    await page.bringToFront();

    await enterResetPin(page, '372658');

    await expect(page.getByRole('status').filter({ hasText: 'Your new PIN is ready.' })).toBeVisible({
      timeout: 20_000,
    });

    await peer.bringToFront();

    await enterResetPin(peer, '372659');

    await expect(peer.getByLabel('Your 12 words', { exact: true })).toBeVisible({ timeout: 20_000 });

    await expect(peer.getByRole('status').filter({ hasText: 'Your new PIN is ready.' })).toHaveCount(0);
  },
);

test(
  'shows how to link a Household without its own backup and resets only that Household',
  { tag: ['@unlock-methods', '@household', '@recovery'] },
  async ({ page }) => {
    test.slow();

    const { email, words } = await setUpVault(page, true);
    const personal = page.url();

    await page.goto('/app/en/household');

    await createHousehold(page);

    const household = page.url();

    await addExpense(page, 'Synthetic market before PIN reset');

    await householdSettings(page, 'Household backup');

    await page.getByRole('button', { name: 'Lock household vault' }).click();

    await forgotPin(page).click();

    await submitResetWords(page, words, email);

    await expect(page.getByText('There’s no backup for this vault. Link from a device that can open it.')).toBeVisible({
      timeout: 20_000,
    });

    await expect(page.getByRole('link', { name: 'Link a device', exact: true })).toBeVisible();

    await expect(page.getByLabel('Your 12 words', { exact: true })).toHaveCount(0);

    await waitForRequestWindow(25);

    await page.goto(household);

    await openHousehold(page, householdPin);

    await householdSettings(page, 'Household backup');

    await page.getByRole('button', { name: 'Set up household backup' }).click();

    await page.getByLabel('Your 12 words', { exact: true }).fill(words);

    await page.getByLabel('Household PIN', { exact: true }).fill(householdPin);

    await waitForRequestWindow(19);

    await page.getByRole('button', { name: 'Set up backup', exact: true }).click();

    await expect(page.getByRole('button', { name: 'Replace this backup', exact: true })).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole('button', { name: 'Lock household vault' }).click();

    await waitForRequestWindow(19);

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await page.goto(household);

    await openHousehold(page, householdPin);

    await page.getByRole('link', { name: /Synthetic market before PIN reset/ }).click();

    const detail = new URL(page.url());
    const entryId = detail.hash.slice('#expense-'.length);

    expect(detail.pathname).toBe('/app/en/household/expenses/detail');
    expect(entryId).toMatch(/^[a-f0-9-]{36}$/);

    const requests: string[] = [];

    page.on('request', (request) => requests.push(request.url()));

    await expireAuthentication(email);

    await page.reload();

    await forgotPin(page).click();

    await expect(page).toHaveURL(
      (reset) =>
        reset.pathname === '/app/en/vault/pairing' && reset.hash === '#forgot-pin' && !reset.href.includes(entryId),
    );

    await submitResetWords(page, words, email);

    await waitForRequestWindow(29);

    await enterResetPin(page, '372658');

    await expect(page).toHaveURL(detail.href, { timeout: 20_000 });

    await expect(page.getByText('Synthetic market before PIN reset', { exact: true })).toBeVisible();

    await waitForRequestWindow(24);

    await page.reload();

    await openHousehold(page, '372658');

    await expect(page.getByText('Synthetic market before PIN reset', { exact: true })).toBeVisible();

    expect(requests.some((request) => request.includes(entryId))).toBe(false);

    await page.goto(personal);

    await page.getByLabel(localPin, { exact: true }).fill(pin);

    await expect(page.getByRole('link', { name: 'Open personal finances', exact: true })).toBeVisible({
      timeout: 20_000,
    });
  },
);
