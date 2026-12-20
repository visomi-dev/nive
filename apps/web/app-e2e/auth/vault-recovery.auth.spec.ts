import { buffer as readStream } from 'node:stream/consumers';
import { randomUUID } from 'node:crypto';

import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { completeVaultPull, expectLedgerAccount, openPersonal, publishLedgerAccount } from './support/ledger';
import {
  completeAuthRequest,
  authClientHeaders,
  expect,
  passwordStart,
  requestPairingWithPin,
  recoveryPassphrase,
  saveRecoveryKey,
  signup,
  test,
  virtualPasskey,
  vaultUnlockUrl,
  addSignInPasskey,
  enrollVaultPasskey,
} from './support/fixtures';

const directory = '/en/vault';
const pin = '048261';
const localPin = (page: Page) => page.getByLabel('Local unlock PIN', { exact: true });
const confirmPin = (page: Page) => page.getByLabel('Confirm your new PIN', { exact: true });

async function chooseRecoveryPin(page: Page) {
  const alternative = page.getByRole('button', { name: 'Use a PIN instead', exact: true });

  await expect(alternative.or(localPin(page))).toBeVisible();

  const visible = await alternative.isVisible();

  if (visible) {
    await alternative.click();
  }
}

async function beginVault(page: Page, label: string) {
  await page.goto(directory);

  await page.getByRole('button', { name: label, exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

  await localPin(page).fill(pin);

  await confirmPin(page).fill(pin);

  await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();

  await page.getByRole('heading', { name: 'Save your recovery key', exact: true }).waitFor();

  await expect(page.getByRole('button', { name: 'I saved my recovery key', exact: true })).toBeDisabled();
}

async function makeVault(page: Page, label: string, account?: string) {
  await beginVault(page, label);

  const passphrase = await recoveryPassphrase(page);
  const download = await saveRecoveryKey(page);

  await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');

  if (account) {
    await publishLedgerAccount(page, account);
  }

  await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');

  const stream = await download.createReadStream();
  const buffer = await readStream(stream);

  expect(buffer.toString('utf8').startsWith('# Nive recovery key\n')).toBe(true);

  return { url: page.url(), passphrase, file: { name: download.suggestedFilename(), mimeType: 'text/plain', buffer } };
}

test(
  'revokes a PIN device and recovers and pairs across signed generations',
  { tag: ['@recovery', '@pairing'] },
  async ({ page, browser }, info) => {
    test.slow();

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    const email = await signup(page);
    const oldNote = 'Synthetic note from generation one';
    const newNote = 'Synthetic note from generation two';
    const owner = await makeVault(page, 'Set up my vault', oldNote);
    const newNoteUrl = new URL(owner.url);

    newNoteUrl.searchParams.set('objectId', randomUUID());
    const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
    const spawnProfile = async () => {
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

      await peer.waitForURL('/en/home');

      await expect(peer.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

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

      await page.getByLabel('Confirm local PIN', { exact: true }).fill(pin);

      await page.getByRole('button', { name: 'Approve this device', exact: true }).click();

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible({ timeout: 45_000 });

      const open = peer.getByRole('link', { name: 'Unlock your vault', exact: true });

      await expect(open).toBeVisible({ timeout: 45_000 });

      await open.click();

      await expectLedgerAccount(peer, oldNote);

      await page.goto(owner.url);

      await localPin(page).fill(pin);

      await expectLedgerAccount(page, oldNote);
    };
    const selectRecover = async (peer: Page, file: typeof owner.file, phrase: string, peerPin: string) => {
      await peer.getByLabel('Vault recovery key file', { exact: true }).setInputFiles(file);

      await peer.getByLabel('Recovery key', { exact: true }).fill(phrase);

      await localPin(peer).fill(peerPin);

      await confirmPin(peer).fill(peerPin);

      await peer.getByRole('button', { name: 'Recover with PIN', exact: true }).click();
    };

    try {
      const revoked = await spawnProfile();

      await pair(revoked, '208146');

      const access = page.getByRole('region', { name: 'Vault access', exact: true });
      const members = access.getByRole('listitem');
      const memberLabels = ['This device (this browser)', 'Another device', 'Recovery key'];

      await expect(members).toHaveCount(memberLabels.length);

      for (const [index, label] of memberLabels.entries()) {
        const member = members.nth(index);
        const id = member.getByTitle(/^[\da-f-]{36}$/i);

        await expect(member.getByText(label, { exact: true })).toBeVisible();

        await expect(id).toHaveCSS('white-space', 'nowrap');

        await expect(id).toHaveCSS('text-overflow', 'ellipsis');
      }

      await expect(members.last().getByText('Manage recovery key', { exact: true })).toBeVisible();

      const revoke = page.getByRole('button', { name: 'Revoke device', exact: true });
      const dialog = page.getByRole('dialog', { name: 'Secure this vault', exact: true });

      await revoke.focus();

      await revoke.press('Enter');

      await expect(dialog).toBeVisible();

      await page.keyboard.press('Escape');

      await expect(dialog).toBeHidden();

      await expect(revoke).toBeFocused();

      await revoke.press('Enter');

      const oldRecoveryId = /^Recipient device: (.+)$/m.exec(owner.file.buffer.toString('utf8'))?.[1] ?? '';

      expect(oldRecoveryId).toBeTruthy();

      await expect(dialog.getByText(oldRecoveryId, { exact: true })).toBeVisible();

      await dialog.getByRole('button', { name: 'Confirm', exact: true }).click();

      await expect(dialog).toBeHidden();

      await expect(page.getByRole('heading', { name: 'Vault access', exact: true })).toBeFocused();

      await expect(revoke).toHaveCount(0);

      await expect(page.getByRole('status').filter({ hasText: 'Older recovery keys no longer work.' })).toBeVisible();

      // Model time passing between sessions so one per-minute address limit does not span the whole lifecycle.
      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await page.getByLabel('Confirm local PIN', { exact: true }).fill(pin);

      const recoverySetup = access.getByRole('button', { name: 'Set up a recovery key', exact: true });

      await expect(recoverySetup).toBeEnabled();

      // Firefox can deliver pointerup without activating the button.
      await recoverySetup.press('Enter');

      const freshPhrase = await recoveryPassphrase(page);
      const download = await saveRecoveryKey(page);
      const stream2 = await download.createReadStream();

      const buffer = await readStream(stream2);
      const freshFile = { name: download.suggestedFilename(), mimeType: 'text/plain', buffer };

      expect(buffer.toString('utf8')).toMatch(
        /Format: visomi.vault-recovery.v4[\s\S]*Generation: 2\nCheckpoint: [\w-]+\nEpoch: \d+/,
      );

      await expect(page.getByRole('status').filter({ hasText: 'Your recovery key is ready to use.' })).toBeVisible();

      await page.goto(newNoteUrl.href);

      await localPin(page).fill(pin);

      await publishLedgerAccount(page, newNote);

      await revoked.goto(newNoteUrl.href);

      await localPin(revoked).fill('208146');

      await expect(
        revoked
          .getByRole('status')
          .filter({ hasText: 'Use your recovery key or link this device to open your vault.' }),
      ).toBeVisible();

      await expect(openPersonal(revoked)).toHaveCount(0);

      const recovered = await spawnProfile();

      await recovered.goto(owner.url);

      await recovered.getByRole('link', { name: 'Link a device', exact: true }).click();

      await recovered.getByText('Use recovery key', { exact: true }).click();

      await chooseRecoveryPin(recovered);

      await selectRecover(recovered, owner.file, owner.passphrase, '371054');

      // Argon2id derivation and network round trips can exceed the default timeout on CI.
      await expect(
        recovered
          .getByRole('status')
          .filter({ hasText: 'Use your recovery key or link this device to open your vault.' }),
      ).toBeVisible({ timeout: 30_000 });

      await selectRecover(recovered, freshFile, freshPhrase, '371054');

      await recovered.getByRole('link', { name: 'Unlock your vault', exact: true }).click();

      await expectLedgerAccount(recovered, oldNote);

      await recovered.goto(newNoteUrl.href);

      await localPin(recovered).fill('371054');

      await expectLedgerAccount(recovered, newNote);

      const newcomer = await spawnProfile();

      await pair(newcomer, '104608');

      await newcomer.goto(newNoteUrl.href);

      await localPin(newcomer).fill('104608');

      await expectLedgerAccount(newcomer, newNote);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  },
);

test(
  'recovers with the original profile gone and deletes only the selected vault',
  { tag: '@recovery' },
  async ({ page, browser }, info) => {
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

      const identity = /^Identity: (.+)$/m.exec(first.file.buffer.toString('utf8'))?.[1] ?? '';

      expect(identity.length).toBeGreaterThan(0);

      let sentPrivateMaterial = false;

      peer.on('request', (request) => {
        const body = request.postData();

        if (
          body &&
          (body.includes(identity) ||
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

      await expect(peer.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

      await peer.goto(first.url);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await peer.getByText('Use recovery key', { exact: true }).click();

      const file = peer.getByLabel('Vault recovery key file', { exact: true });
      const recover = peer.getByRole('button', { name: 'Recover with PIN', exact: true });

      await file.setInputFiles({ ...first.file, buffer: Buffer.from('{"format":"visomi.vault-recovery.v1"}') });

      await chooseRecoveryPin(peer);

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await recover.click();

      await expect(
        peer
          .getByRole('status')
          .filter({ hasText: 'We couldn’t open the file. Check the file and your recovery key.' }),
      ).toBeVisible({
        timeout: 30_000,
      });

      await file.setInputFiles(other.file);

      await peer.getByLabel('Recovery key', { exact: true }).fill(other.passphrase);

      await localPin(peer).fill(pin);

      await confirmPin(peer).fill(pin);

      await recover.click();

      await expect(
        peer
          .getByRole('status')
          .filter({ hasText: 'We couldn’t open the file. Check the file and your recovery key.' }),
      ).toBeVisible({
        timeout: 30_000,
      });

      await file.setInputFiles(first.file);

      await peer.getByLabel('Recovery key', { exact: true }).fill(first.passphrase);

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

      await Promise.all([interrupted, recover.click()]);

      await expect(peer.getByRole('status').filter({ hasText: 'Private storage is unavailable' })).toBeVisible({
        timeout: 30_000,
      });

      await localPin(peer).fill('371054');

      await confirmPin(peer).fill('371054');

      await recover.click();

      await expect(
        peer.getByRole('status').filter({
          hasText: 'We couldn’t verify the key on this device. Enter the PIN from your previous attempt.',
        }),
      ).toBeVisible({ timeout: 30_000 });

      await expect(peer.getByRole('link', { name: 'Unlock your vault', exact: true })).toHaveCount(0, {
        timeout: 30_000,
      });

      await test.step('Retry committed recovery and read the restored ledger', async () => {
        await localPin(peer).fill(pin);

        await confirmPin(peer).fill(pin);

        await recover.click();

        const open = peer.getByRole('link', { name: 'Unlock your vault', exact: true });

        await expect(open).toBeVisible({ timeout: 30_000 });

        await open.click({ timeout: 10_000 });

        await expectLedgerAccount(peer, 'Synthetic first vault note');
      });

      await peer.reload();

      await expect(peer).toHaveURL(vaultUnlockUrl(first.url));

      await localPin(peer).fill(pin);

      await expectLedgerAccount(peer, 'Synthetic first vault note');

      await peer.goto(directory);

      const otherRow = peer.getByRole('listitem').filter({ hasText: otherId });

      await expect(otherRow.getByRole('heading', { name: 'Personal vault', exact: true })).toBeVisible();

      await expect(otherRow.getByText(otherId, { exact: false })).toBeHidden();

      await otherRow.getByText('Manage vault', { exact: true }).press('Enter');

      await expect(otherRow.getByText(otherId, { exact: false })).toBeVisible();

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
        .getByRole('listitem')
        .filter({ hasText: firstId })
        .getByRole('button', { name: /Unlock your vault/ })
        .click();

      await expect(peer).toHaveURL(vaultUnlockUrl(first.url));

      await localPin(peer).fill(pin);

      await expectLedgerAccount(peer, 'Synthetic first vault note');

      expect(sentPrivateMaterial).toBe(false);
    } finally {
      await fresh.close();
    }
  },
);

test(
  'enrolls recovery on an existing vault and restores it with an existing passkey',
  { tag: '@recovery' },
  async ({ page, browser, browserName }, info) => {
    // eslint-disable-next-line playwright/no-skipped-test
    test.skip(browserName !== 'chromium', 'Requires a Chromium virtual PRF authenticator');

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

    const vault = await makeVault(page, 'Set up my vault', 'Synthetic legacy note');

    await page.getByText('Manage recovery key', { exact: true }).click();

    await page.getByLabel('Confirm local PIN', { exact: true }).fill(pin);

    const recoverySetup = page.getByRole('button', { name: 'Set up a recovery key', exact: true });

    await expect(recoverySetup).toBeEnabled();

    await recoverySetup.press('Enter');

    const phrase = await recoveryPassphrase(page);
    const saved = await saveRecoveryKey(page);

    await expect(page.getByText('Your recovery key is ready to use.', { exact: true })).toBeVisible();

    const updated = 'Synthetic edit after enrolling recovery';

    await publishLedgerAccount(page, updated);

    await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');

    const stream = await saved.createReadStream();
    const buffer = await readStream(stream);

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

      await expect(peer.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

      await addSignInPasskey(peer);

      await enrollVaultPasskey(peer, vault.url);

      const enrolled = await credentialIds();

      expect(enrolled).toHaveLength(2);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await peer.getByText('Use recovery key', { exact: true }).click();

      await peer
        .getByLabel('Vault recovery key file', { exact: true })
        .setInputFiles({ name: 'synthetic-recovery.txt', mimeType: 'text/plain', buffer });

      await peer.getByLabel('Recovery key', { exact: true }).fill(phrase);

      await peer.getByRole('button', { name: 'Recover with a passkey', exact: true }).click();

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

      await expect(peer.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

      await beginVault(peer, 'Continue vault setup');

      expect(peer.url()).toBe(page.url());

      const phrase = await recoveryPassphrase(page);
      const winner = await completeVaultPull(page, () => saveRecoveryKey(page));

      await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');

      const note = 'Synthetic winning setup';

      await publishLedgerAccount(page, note);

      await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');

      const [loser] = await Promise.all([
        peer.waitForResponse((response) => response.url().endsWith('/devices/bootstrap')),
        saveRecoveryKey(peer),
      ]);

      expect(loser.status()).toBe(409);

      await peer.goto(page.url());

      const security = await peer.getByRole('link', { name: 'Link a device', exact: true }).getAttribute('href');

      await peer.goto(security!);

      await peer.getByText('Use recovery key', { exact: true }).click();

      const stream = await winner.createReadStream();
      const recoveryBytes = await readStream(stream);

      await peer.getByLabel('Vault recovery key file', { exact: true }).setInputFiles({
        name: 'synthetic-recovery.txt',
        mimeType: 'text/plain',
        buffer: recoveryBytes,
      });

      await peer.getByLabel('Recovery key', { exact: true }).fill(phrase);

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

      await peer.getByRole('button', { name: 'Use this device’s passkey', exact: true }).click();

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
