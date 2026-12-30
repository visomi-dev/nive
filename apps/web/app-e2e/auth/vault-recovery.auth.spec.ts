/* eslint-disable max-lines -- Keep the existing-vault recovery scenarios together in the same auth shard. */
import { randomUUID } from 'node:crypto';

import type { Locator, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectStackedActions } from './support/action-layout';
import {
  personalTopic,
  completeVaultPull,
  expectLedgerAccount,
  ledgerAccount,
  openPersonal,
  publishLedgerAccount,
} from './support/ledger';
import {
  completeAuthRequest,
  chooseRecoveryPin,
  authClientHeaders,
  expect,
  expectLockedHome,
  passwordStart,
  requestPairingWithPin,
  startVaultRecovery,
  saveRecoveryWords,
  signup,
  test,
  waitForRequestWindow,
  virtualPasskey,
  vaultUnlockUrl,
  createAccountPasskey,
} from './support/fixtures';

const directory = '/app/en/vault';
const pin = '048261';
const legacyAccount = 'Synthetic legacy note';
const localPin = (page: Page) => page.getByLabel('Your PIN', { exact: true });
const confirmPin = (page: Page) => page.getByLabel('Repeat your PIN', { exact: true });

async function selectRecover(peer: Page, phrase: string, peerPin: string) {
  await peer.getByLabel('Your 12 words', { exact: true }).fill(phrase);

  await localPin(peer).fill(peerPin);

  await confirmPin(peer).fill(peerPin);

  await peer.getByRole('button', { name: 'Recover with a PIN', exact: true }).click();
}

async function saveDeviceBackup(page: Page, url: string): Promise<string> {
  await page.goto(url);

  await localPin(page).fill('208146');

  await page.getByRole('link', { name: 'Your 12 words', exact: true }).click();

  await page.getByRole('button', { name: 'Set up another backup', exact: true }).click();

  await page.getByLabel('Your PIN', { exact: true }).fill('208146');

  await page.getByRole('button', { name: 'Set up a vault backup', exact: true }).click();

  return saveRecoveryWords(page);
}

function holdRequest() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { pending, release };
}

async function confirmDuringReconciliation(page: Page, dialog: Locator, confirm: Locator, releasePull: () => void) {
  const retry = holdRequest();
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  const status = dialog.getByRole('status');
  let reads = 0;

  await page.route(
    '**/devices',
    async (route) => {
      const attempt = ++reads;

      if (attempt > 1) {
        await retry.pending;
      }

      // Exercise both retries and leave the deliberate failure without a pause for the next action.
      await route.fulfill({
        status: 429,
        headers: { 'Retry-After': attempt === 3 ? '0' : '1' },
        json: { error: 'rate_limited' },
      });
    },
    { times: 3 },
  );

  try {
    await confirm.click();

    await expect(status).toHaveText('Updating vault access…');

    await expect(cancel).toBeEnabled();

    expect(reads).toBe(0);

    const throttled = page.waitForResponse(
      (response) => response.url().endsWith('/devices') && response.status() === 429,
    );

    releasePull();

    await throttled;

    await expect(status).toHaveText('Updating vault access…');

    await expect(cancel).toBeDisabled();
  } finally {
    retry.release();
  }

  await expect(dialog.getByRole('alert')).toContainText('Vault access could not be updated.');

  await expect(status).toHaveCount(0);

  await expect(cancel).toBeEnabled();

  expect(reads).toBe(3);

  await cancel.click();
}

async function checkDeviceWords(spawn: () => Promise<Page>, url: string, words: string, reason: string) {
  const peer = await spawn();

  await peer.goto(url);

  await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

  await startVaultRecovery(peer);

  await chooseRecoveryPin(peer);

  await waitForRequestWindow(20);

  await selectRecover(peer, words, '420618');

  if (reason === 'It was lost or stolen') {
    await expect(peer.getByText('These words don’t match.', { exact: true })).toBeVisible();
  } else {
    await expect(peer.getByText('Recovered', { exact: true })).toBeVisible({ timeout: 20_000 });
  }

  await peer.context().close();
}

async function beginVault(page: Page, label: string) {
  await page.goto(directory);

  await page.getByRole('button', { name: label, exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN$/ }).click();

  await localPin(page).fill(pin);

  await confirmPin(page).fill(pin);

  await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

  await page.getByRole('heading', { name: 'Save your 12 words', exact: true }).waitFor();

  await expect(page.getByRole('button', { name: 'Confirm vault backup', exact: true })).toBeDisabled();
}

async function makeVault(page: Page, label: string, account?: string) {
  await beginVault(page, label);

  const passphrase = await saveRecoveryWords(page);

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

  if (account) {
    await publishLedgerAccount(page, account);
  }

  await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

  return { url: page.url(), passphrase };
}

for (const reason of ['I no longer use it', 'It was lost or stolen'] as const) {
  test(
    `revokes a PIN device and recovers and pairs across signed generations (${reason})`,
    { tag: ['@recovery', '@pairing'] },
    async ({ page, browser }, info) => {
      // This journey crosses multiple real windows as it provisions, revokes, recovers and pairs again.
      test.setTimeout(420_000);

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      const email = await signup(page);
      const oldNote = 'Synthetic note from generation one';
      const newNote = 'Synthetic note from generation two';
      const owner = await makeVault(page, 'Set up my vault', oldNote);
      const newNoteUrl = new URL(owner.url);

      newNoteUrl.searchParams.set('objectId', randomUUID());
      const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
      const spawnProfile = async (vaultRequests = 15) => {
        await waitForRequestWindow(vaultRequests);

        const context = await browser.newContext({
          baseURL: info.project.use.baseURL,
          extraHTTPHeaders: authClientHeaders(),
        });

        contexts.push(context);
        const peer = await context.newPage();

        await passwordStart(peer, email);

        const emailCode = await readMailCode(email);

        await completeAuthRequest(peer, 'password/verify', () =>
          peer.getByLabel('Verification code', { exact: true }).fill(emailCode),
        );

        await expectLockedHome(peer);

        return peer;
      };
      const pair = async (peer: Page, peerPin: string) => {
        await peer.goto(owner.url);

        await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

        await chooseRecoveryPin(peer);

        await localPin(peer).fill(peerPin);

        await confirmPin(peer).fill(peerPin);

        await requestPairingWithPin(peer);

        const code = peer.getByRole('status', { name: /^Pairing code, / });

        await expect(code).toHaveText(/^[0-9]{4} [0-9]{4}$/);

        const link = peer.getByRole('link', { name: 'Review link for the other device', exact: true });

        await expect(link).toHaveAttribute('href');

        const review = await link.getAttribute('href');

        // Keep the original unlocked profile alive while visiting the review link.
        await page.getByRole('link', { name: 'Link a device', exact: true }).click();

        const url = new URL(review!);

        await page
          .getByRole('link', { name: 'Review request', exact: true })
          .and(page.locator(`[href="${url.pathname}${url.search}"]`))
          .click();

        const pairingCode = await code.innerText();

        await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

        await page.getByLabel('Your PIN', { exact: true }).fill(pin);

        await page.getByRole('button', { name: 'Approve this device', exact: true }).click();

        await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

        const open = peer.getByRole('link', { name: 'Unlock your vault', exact: true });

        await expect(open).toBeVisible({ timeout: 45_000 });

        await waitForRequestWindow(18);

        await open.click();

        await expectLedgerAccount(peer, oldNote);

        // The next peer action opens a fresh document. Stop its background sync during the owner's check.
        await peer.goto('about:blank');

        await waitForRequestWindow(16);

        await page.goto(owner.url);

        await localPin(page).fill(pin);

        await expectLedgerAccount(page, oldNote, { timeout: 20_000 });
      };

      const pull = holdRequest();
      const pullStarted = holdRequest();

      try {
        const revoked = await spawnProfile(45);

        await pair(revoked, '208146');

        await page.getByRole('link', { name: 'Devices', exact: true }).click();

        const members = page.getByRole('list', { name: 'Devices', exact: true }).getByRole('listitem');

        await expect(members).toHaveCount(2);

        await expect(members.nth(0)).toContainText('This device');

        await expect(members.nth(1)).toContainText('Another device');

        await page.goto('about:blank');

        // Leave room for the two profiles to save the backup and reopen Devices.
        await waitForRequestWindow(49);

        const deviceBackup = await saveDeviceBackup(revoked, owner.url);

        await waitForRequestWindow(14);

        // Give the removal flow its own server request budget after pairing and setting up the backup.
        await page.context().setExtraHTTPHeaders(authClientHeaders());

        const devices = new URL(owner.url);

        devices.pathname = '/app/en/vault/devices';

        await page.goto(devices.href);

        await expect(page).toHaveURL(/\/vault\/devices\/unlock(?:[?#]|$)/);

        const unlock = localPin(page);

        await expect(unlock).toBeVisible();

        await page.route(
          '**/sync/pull',
          async (route) => {
            pullStarted.release();

            await pull.pending;

            await route.continue();
          },
          { times: 1 },
        );

        await unlock.fill(pin);

        await expect(members).toHaveCount(2, { timeout: 20_000 });

        // This profile next returns to verify that its old PIN cannot open the new generation.
        await revoked.goto('about:blank');

        const revoke = members.getByRole('button', { name: /^Another device .+ Remove$/ });
        const dialog = page.getByRole('dialog', { name: 'Why remove this device?', exact: true });

        await expect(revoke).toHaveAccessibleName(/^Another device [A-Z][a-z]{2} \d{1,2}, \d{4} Remove$/);

        await revoke.focus();

        await revoke.press('Enter');

        await expect(dialog.getByRole('heading', { level: 2, name: 'Why remove this device?' })).toBeVisible();

        const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });

        const unused = dialog.getByRole('button', { name: 'I no longer use it', exact: true });
        const lost = dialog.getByRole('button', { name: 'It was lost or stolen', exact: true });

        await expect(cancel).toBeFocused();

        await expect(dialog.getByRole('button')).toHaveText(['I no longer use it', 'It was lost or stolen', 'Cancel']);

        await expectStackedActions({ group: cancel.locator('..'), buttons: [unused, lost] }, cancel);

        await page.keyboard.press('Escape');

        await expect(dialog).toBeHidden();

        await expect(revoke).toBeFocused();

        await revoke.press('Enter');

        await expect(
          dialog.getByText('If it was lost or stolen, backups set up from it will stop working.'),
        ).toBeVisible();

        const confirm = dialog.getByRole('button', { name: reason, exact: true });

        await test.step('Keep the tap during a vault pull and show progress through a rate-limited roster read', async () => {
          await pullStarted.pending;

          await confirmDuringReconciliation(page, dialog, confirm, pull.release);

          await expect(revoke).toBeFocused();
        });

        await waitForRequestWindow();

        // Reopen the current roster without the intercepted requests before trying the real change.
        await page.reload();

        await localPin(page).fill(pin);

        await expect(members).toHaveCount(2, { timeout: 20_000 });

        await revoke.click();

        await confirm.click();

        await expect(dialog).toBeHidden({ timeout: 20_000 });

        await expect(page.getByRole('heading', { name: 'Devices', exact: true })).toBeFocused();

        await expect(revoke).toHaveCount(0);

        await expect(page.getByRole('status').filter({ hasText: 'Save 12 new words' })).toHaveCount(
          Number(reason === 'It was lost or stolen'),
        );

        await page.goto('about:blank');

        await checkDeviceWords(() => spawnProfile(36), owner.url, deviceBackup, reason);

        await waitForRequestWindow(24);

        await page.context().setExtraHTTPHeaders(authClientHeaders());

        await page.goto(newNoteUrl.href);

        await localPin(page).fill(pin);

        await publishLedgerAccount(page, newNote);

        await revoked.goto(newNoteUrl.href);

        await localPin(revoked).fill('208146');

        await expect(
          revoked.getByRole('status').filter({ hasText: 'Recover your vault with your words or link this device.' }),
        ).toBeVisible({ timeout: 20_000 });

        await expect(openPersonal(revoked)).toHaveCount(0);

        await revoked.context().close();

        const recovered = await spawnProfile(36);

        await recovered.goto(owner.url);

        await recovered.getByRole('link', { name: 'Link a device', exact: true }).click();

        await startVaultRecovery(recovered);

        await chooseRecoveryPin(recovered);

        await selectRecover(recovered, owner.passphrase, '371054');

        await waitForRequestWindow(18);

        await recovered.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

        await expectLedgerAccount(recovered, oldNote);

        await recovered.goto(newNoteUrl.href);

        await localPin(recovered).fill('371054');

        await expectLedgerAccount(recovered, newNote, { timeout: 20_000 });

        await recovered.context().close();

        const newcomer = await spawnProfile(45);

        await pair(newcomer, '104608');

        await page.goto('about:blank');

        await waitForRequestWindow(18);

        await newcomer.goto(newNoteUrl.href);

        await localPin(newcomer).fill('104608');

        await expectLedgerAccount(newcomer, newNote, { timeout: 20_000 });
      } finally {
        pull.release();

        await Promise.all(contexts.map((context) => context.close()));
      }
    },
  );
}

test(
  'recovers with the original profile gone and deletes only the selected vault',
  { tag: '@recovery' },
  async ({ page, browser }, info) => {
    // Provisioning and restoration are separated by a real account-window boundary.
    test.slow();

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    const email = await signup(page);
    const first = await makeVault(page, 'Set up my vault', 'Synthetic first vault note');
    const other = await makeVault(page, 'Create another vault');
    const firstId = new URL(first.url).searchParams.get('scopeId')!;
    const otherId = new URL(other.url).searchParams.get('scopeId')!;

    expect(firstId).not.toBe(otherId);

    // Closing the entire original browser context drops open keys, cookies and local storage.
    await page.context().close();

    const fresh = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await fresh.newPage();

      let sentPrivateMaterial = false;

      peer.on('request', (request) => {
        const body = request.postData();

        if (
          body &&
          (body.includes(first.passphrase) ||
            /visomi\.vault-recovery\.v[234]|"048261"|Synthetic first vault note|Synthetic independent note/.test(body))
        ) {
          sentPrivateMaterial = true;
        }
      });

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await completeAuthRequest(peer, 'password/verify', () =>
        peer.getByLabel('Verification code', { exact: true }).fill(code),
      );

      await expectLockedHome(peer);

      await waitForRequestWindow(30);

      await peer.goto(first.url);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(peer);

      const words = peer.getByLabel('Your 12 words', { exact: true });
      const recover = peer.getByRole('button', { name: 'Recover with a PIN', exact: true });
      const retry = peer.getByRole('button', { name: 'Retry unfinished vaults', exact: true });

      await words.fill(other.passphrase);

      await chooseRecoveryPin(peer);

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await recover.click();

      await expect(peer.getByRole('status').filter({ hasText: 'These words don’t match.' })).toBeVisible();

      await expect
        .poll(async () => {
          const value = await words.inputValue();

          return value.length;
        })
        .toBe(0);

      await words.fill(first.passphrase);

      // The server commits the approval, but the recipient never gets its reply.
      let approvalInterrupted!: () => void;
      let interruptionFailed!: (error: unknown) => void;
      const interrupted = new Promise<void>((resolve, reject) => {
        approvalInterrupted = resolve;
        interruptionFailed = reject;
      });

      await peer.route(
        `**/scopes/${firstId}/domains/private-resources/devices/approve`,
        async (route) => {
          try {
            const committed = await route.fetch();

            expect(committed.ok()).toBe(true);

            await route.abort('failed');

            approvalInterrupted();
          } catch (error) {
            interruptionFailed(error);
          }
        },
        { times: 1 },
      );

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await Promise.all([interrupted, retry.click()]);

      await expect(peer.getByRole('status').filter({ hasText: 'Try again later.' })).toBeVisible({
        timeout: 30_000,
      });

      await expect
        .poll(async () => {
          const value = await words.inputValue();

          return value.length;
        })
        .toBe(0);

      await words.fill(first.passphrase);

      await localPin(peer).fill('371054');

      await confirmPin(peer).fill('371054');

      await retry.click();

      await expect(
        peer.getByRole('status').filter({
          hasText: 'We couldn’t verify the key on this device. Enter the PIN from your previous attempt.',
        }),
      ).toBeVisible({ timeout: 30_000 });

      await expect(peer.getByRole('link', { name: 'Unlock your vault', exact: true })).toHaveCount(0, {
        timeout: 30_000,
      });

      await waitForRequestWindow(28);

      await test.step('Retry committed recovery and read the restored ledger', async () => {
        await words.fill(first.passphrase);

        await localPin(peer).fill(pin);

        await confirmPin(peer).fill(pin);

        await retry.click();

        const open = peer.getByRole('link', { name: 'Unlock your vault', exact: true });

        await expect(open).toBeVisible({ timeout: 30_000 });

        await open.click({ timeout: 10_000 });

        await expectLedgerAccount(peer, 'Synthetic first vault note');
      });

      await peer.reload();

      await expect(peer).toHaveURL(vaultUnlockUrl(first.url));

      await localPin(peer).fill(pin);

      await expectLedgerAccount(peer, 'Synthetic first vault note', { timeout: 20_000 });

      await peer.goto(directory);

      const otherRow = peer.locator(`[data-vault-workspace="${otherId}"]`);

      await expect(otherRow.getByRole('button', { name: /^Personal vault/ })).toBeVisible();

      await expect(otherRow.getByText(otherId, { exact: false })).toHaveCount(0);

      const chooseDeletion = async () => {
        await peer.getByRole('link', { name: 'Delete vault', exact: true }).click();

        await otherRow.getByRole('link', { name: /^Personal vault/ }).click();

        const destination = new URL(peer.url());

        expect(destination.pathname).toBe('/app/en/vault/delete');
        expect(destination.search).toBe('');
        expect(destination.hash.endsWith(otherId)).toBe(true);

        await expect(peer.getByRole('heading', { name: 'Delete this vault?', exact: true })).toBeVisible();
      };

      await waitForRequestWindow();

      await chooseDeletion();

      await peer.getByRole('button', { name: 'Cancel', exact: true }).click();

      await expect(otherRow.getByRole('button', { name: /^Personal vault/ })).toBeVisible();

      await chooseDeletion();

      const [deleted] = await Promise.all([
        peer.waitForResponse(
          (response) => response.request().method() === 'DELETE' && response.url().endsWith(`/${otherId}`),
        ),
        peer.getByRole('button', { name: 'Permanently delete this vault', exact: true }).click(),
      ]);

      expect(deleted.ok()).toBe(true);

      await expect(peer).toHaveURL(directory);

      await expect(otherRow).toHaveCount(0);

      await peer
        .locator(`[data-vault-workspace="${firstId}"]`)
        .getByRole('button', { name: /^Personal vault/ })
        .click();

      await expect(peer).toHaveURL(vaultUnlockUrl(first.url));

      await localPin(peer).fill(pin);

      await expectLedgerAccount(peer, 'Synthetic first vault note', { timeout: 20_000 });

      expect(sentPrivateMaterial).toBe(false);
    } finally {
      await fresh.close();
    }
  },
);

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

      await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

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

      await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

      await expectLedgerAccount(peer, note);

      const afterRetry = await credentialIds();

      expect(afterRetry).toEqual(afterCreate);
    } finally {
      await other.close();
    }
  },
);
