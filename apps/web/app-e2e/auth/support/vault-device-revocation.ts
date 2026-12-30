import { randomUUID } from 'node:crypto';

import type { Browser, Locator, Page, TestInfo } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectStackedActions } from './action-layout';
import { expectLedgerAccount, openPersonal, publishLedgerAccount } from './ledger';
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
} from './fixtures';
import { confirmPin, localPin, makeVault, pin, selectRecover } from './vault-recovery';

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

export function revokePinDevice(reason: 'I no longer use it' | 'It was lost or stolen') {
  return async ({ page, browser }: { page: Page; browser: Browser }, info: TestInfo) => {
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
  };
}
