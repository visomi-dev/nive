/* eslint-disable max-lines -- Keep the existing-vault recovery scenarios together in the same auth shard. */
import { randomUUID } from 'node:crypto';

import type { Locator, Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  personalTopic,
  completeVaultPull,
  expectLedgerAccount,
  holdVaultPull,
  ledgerAccount,
  openPersonal,
  publishLedgerAccount,
  vaultSync,
} from './support/ledger';
import {
  completeAuthRequest,
  chooseRecoveryPin,
  clickDuring,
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
  addSignInPasskey,
  enrollVaultPasskey,
} from './support/fixtures';

const directory = '/en/vault';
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

  const pull = await holdVaultPull(page);

  try {
    await localPin(page).fill('208146');

    await pull.requested;

    // The backup controls must keep their position as the unlock pull finishes.
    await expect(vaultSync(page)).toHaveText('Syncing your data…');

    await clickDuring(page.getByText('Manage vault backup', { exact: true }), async () => {
      pull.release();

      await expect(vaultSync(page)).toHaveText('Your data is synced');
    });
  } finally {
    pull.release();
  }

  await expect(page.locator('#vault-backup')).toHaveJSProperty('open', true);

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

async function checkBackupRemoval(access: ReturnType<Page['getByRole']>, reason: string) {
  // Reconciliation can block backup actions after the roster already reflects the revocation.
  await expect(access.getByText('Recovery backup', { exact: true })).toHaveCount(
    reason === 'It was lost or stolen' ? 1 : 2,
  );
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
        const [handoff] = await Promise.all([
          peer.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/handoff/exchange'),
          completeAuthRequest(peer, 'password/verify', () =>
            peer.getByLabel('Verification code', { exact: true }).fill(emailCode),
          ),
        ]);

        expect(handoff.status()).toBe(200);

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

        const access = page.getByRole('region', { name: 'Vault access', exact: true });
        const members = access.getByRole('listitem');
        const memberLabels = ['This device (this browser)', 'Another device', 'Recovery backup'];

        await expect(members).toHaveCount(memberLabels.length);

        for (const [index, label] of memberLabels.entries()) {
          const member = members.nth(index);
          const id = member.getByTitle(/^[\da-f-]{36}$/i);

          await expect(member.getByText(label, { exact: true })).toBeVisible();

          await expect(id).toHaveCount(0);
        }

        await expect(members.last().getByRole('button', { name: 'Replace this backup' })).toBeVisible();

        await page.goto('about:blank');

        // Leave room for the two profiles to save the backup and reopen Vault access.
        await waitForRequestWindow(49);

        const deviceBackup = await saveDeviceBackup(revoked, owner.url);

        await waitForRequestWindow(14);

        await page.route(
          '**/sync/pull',
          async (route) => {
            pullStarted.release();

            await pull.pending;

            await route.continue();
          },
          { times: 1 },
        );

        await page.context().setExtraHTTPHeaders(authClientHeaders());

        await page.goto(owner.url);

        await localPin(page).fill(pin);

        await expect(members).toHaveCount(4, { timeout: 20_000 });

        // This profile next returns to verify that its old PIN cannot open the new generation.
        await revoked.goto('about:blank');

        const oldRecoveryId = await members
          .last()
          .locator('[id^="vault-member-"]')
          .getAttribute('id')
          .then((id) => id?.replace('vault-member-', ''));

        const revoke = page.getByRole('button', { name: 'Revoke device', exact: true });
        const dialog = page.getByRole('dialog', { name: 'Why remove this device?', exact: true });

        await revoke.focus();

        await revoke.press('Enter');

        await expect(dialog).toBeVisible();

        await page.keyboard.press('Escape');

        await expect(dialog).toBeHidden();

        await expect(revoke).toBeFocused();

        await revoke.press('Enter');

        await expect(dialog.getByText(oldRecoveryId!, { exact: true })).toHaveCount(0);

        await expect(
          dialog.getByText('If it was lost or stolen, backups set up from it will stop working.'),
        ).toBeVisible();

        const confirm = dialog.getByRole('button', { name: reason, exact: true });

        await test.step('Keep the tap during a vault pull and show progress through a rate-limited roster read', async () => {
          await pullStarted.pending;

          await confirmDuringReconciliation(page, dialog, confirm, pull.release);

          await waitForRequestWindow(21);

          await expect(revoke).toBeFocused();

          await revoke.press('Enter');
        });

        await confirm.click();

        await expect(dialog).toBeHidden();

        await expect(page.getByRole('heading', { name: 'Vault access', exact: true })).toBeFocused();

        await expect(revoke).toHaveCount(0);

        await checkBackupRemoval(access, reason);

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
    test.setTimeout(120_000);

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
            /visomi\.vault-recovery\.v[23]|"048261"|Synthetic first vault note|Synthetic independent note/.test(body))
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

      await expect(otherRow.getByRole('heading', { name: 'Personal vault', exact: true })).toBeVisible();

      await expect(otherRow.getByText(otherId, { exact: false })).toHaveCount(0);

      await otherRow.getByText('Manage vault', { exact: true }).press('Enter');

      await expect(otherRow.getByText(otherId, { exact: false })).toHaveCount(0);

      await otherRow.getByRole('button', { name: 'Delete vault', exact: true }).click();

      await otherRow.getByRole('button', { name: 'Cancel', exact: true }).click();

      await expect(otherRow.getByRole('button', { name: /Unlock your vault/ })).toBeVisible();

      await otherRow.getByRole('button', { name: 'Delete vault', exact: true }).click();

      const [deleted] = await Promise.all([
        peer.waitForResponse(
          (response) => response.request().method() === 'DELETE' && response.url().endsWith(`/${otherId}`),
        ),
        otherRow.getByRole('button', { name: 'Permanently delete this vault', exact: true }).click(),
      ]);

      expect(deleted.ok()).toBe(true);

      await expect(otherRow).toHaveCount(0);

      await peer
        .locator(`[data-vault-workspace="${firstId}"]`)
        .getByRole('button', { name: /Unlock your vault/ })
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

  await page.getByText('Manage vault backup', { exact: true }).click();

  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  const recoverySetup = page.getByRole('button', { name: 'Set up a vault backup', exact: true });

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

      await openPersonal(page).click();

      await expect(page).toHaveURL(/\/personal(?:[?#]|$)/);
    } finally {
      forwardApproval();
    }
  };

  const [approved, pull] = await Promise.all([
    page.waitForResponse('**/devices/approve'),
    page.waitForResponse('**/sync/pull'),
    navigate(),
  ]);

  expect(approved.ok()).toBe(true);
  expect(pull.ok(), `Vault pull returned HTTP ${pull.status()}`).toBe(true);
  expect(pull.request().postDataJSON().authorization.epoch).toBe(approved.request().postDataJSON().payload.epoch);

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

      await addSignInPasskey(peer);

      await enrollVaultPasskey(peer, vault.url);

      const enrolled = await credentialIds();

      expect(enrolled).toHaveLength(2);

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

      await expect(peer).toHaveURL('/en/welcome');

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

      await peer.getByLabel('Your 12 words', { exact: true }).fill(phrase);

      await peer.getByText('Other passkey options', { exact: true }).click();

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

      const create = peer.getByRole('button', { name: 'Create a new passkey for this device', exact: true });

      await create.click();

      await peer.getByRole('button', { name: 'Use a passkey', exact: true }).click();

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

      await peer.getByRole('button', { name: 'Use this device’s passkey', exact: true }).click();

      await waitForRequestWindow(36);

      await peer.getByRole('button', { name: 'Link with a passkey', exact: true }).click();

      await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

      await expectLedgerAccount(peer, note);

      const afterRetry = await credentialIds();

      expect(afterRetry).toEqual(afterCreate);
    } finally {
      await other.close();
    }
  },
);
