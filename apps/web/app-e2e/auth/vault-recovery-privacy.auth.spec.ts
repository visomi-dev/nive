import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  authClientHeaders,
  completeAuthRequest,
  expect,
  passwordStart,
  saveRecoveryWords,
  signup,
  startVaultRecovery,
  test,
} from './support/fixtures';

const pin = '048261';
const pinInput = (page: Page) => page.getByLabel('Local unlock PIN', { exact: true });
const confirmation = (page: Page) => page.getByLabel('Confirm your new PIN', { exact: true });
const wordsList = (page: Page) => page.locator('[data-vault-recovery-words]');

async function submitSetupPin(page: Page) {
  await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();

  await expect(wordsList(page)).toBeVisible({ timeout: 20_000 });
}

async function startSetup(page: Page) {
  await page.goto('/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN (on this device|instead)$/ }).click();

  await pinInput(page).fill(pin);

  await confirmation(page).fill(pin);

  await submitSetupPin(page);
}

async function hidePage(page: Page, sensitiveControls: string) {
  const remaining = await page.evaluate((selector) => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));

    return document.querySelectorAll(selector).length;
  }, sensitiveControls);

  expect(remaining).toBe(0);

  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
}

test(
  'clears unsubmitted recovery words, files and PINs on idle or page exit',
  { tag: '@recovery' },
  async ({ page, browser }, info) => {
    const email = await signup(page);

    await startSetup(page);

    await expect(wordsList(page)).toHaveAttribute('translate', 'no');

    await saveRecoveryWords(page);

    await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');

    const context = await browser.newContext({
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await context.newPage();

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await completeAuthRequest(peer, 'password/verify', async () => {
        await peer.getByLabel('Verification code', { exact: true }).fill(code);
      });

      await expect(peer.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

      await peer.goto(page.url());

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(peer);

      await peer.clock.install();

      const words = peer.getByLabel('Your 12 words', { exact: true });

      await expect(words).toHaveAttribute('translate', 'no');

      await peer.getByRole('button', { name: 'Use a PIN instead', exact: true }).or(pinInput(peer)).first().click();

      await pinInput(peer).fill(pin);

      await confirmation(peer).fill(pin);

      await peer.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

      await expect(pinInput(peer)).toHaveValue(pin);

      // Setting only a PIN must start the inactivity deadline as well.
      await peer.clock.fastForward(300_000);

      await expect(pinInput(peer)).toHaveValue('');

      await expect(confirmation(peer)).toHaveValue('');

      await words.fill('synthetic recovery words');

      await pinInput(peer).fill(pin);

      await hidePage(peer, '#recover-vault-words, #vault-pairing-pin');

      await expect(words).toHaveValue('');

      await expect(pinInput(peer)).toHaveValue('');

      await peer.getByRole('button', { name: 'I have a recovery file', exact: true }).click();

      const file = peer.getByLabel('Recovery file (.txt)', { exact: true });

      await file.setInputFiles({
        name: 'synthetic.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Synthetic recovery file'),
      });

      const phrase = peer.getByLabel('Six words from your backup', { exact: true });

      await expect(phrase).toHaveAttribute('translate', 'no');

      await phrase.fill('synthetic file words');

      await pinInput(peer).fill(pin);

      await hidePage(peer, '#recover-vault-file, #recover-vault-phrase, #vault-pairing-pin');

      await expect(file).toHaveValue('');

      await expect(phrase).toHaveCount(0);

      await expect(pinInput(peer)).toHaveCount(0);
    } finally {
      await context.close();
    }
  },
);

test(
  'hides unconfirmed setup words on page exit and resumes the same vault',
  { tag: '@vault-setup' },
  async ({ page }) => {
    await signup(page);

    await startSetup(page);

    const reserved = page.url();

    await page.getByRole('checkbox', { name: 'I saved all 12 words', exact: true }).check();

    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

    await expect(wordsList(page)).toBeVisible();

    await hidePage(page, '[data-vault-recovery-words]');

    await expect(wordsList(page)).toHaveCount(0);

    await expect(page.getByRole('status').filter({ hasText: 'Recovery setup expired.' })).toHaveText(
      'Recovery setup expired. Keep all the words you’ve saved and set up a new backup.',
    );

    await pinInput(page).fill(pin);

    await submitSetupPin(page);

    expect(page.url()).toBe(reserved);

    await saveRecoveryWords(page);

    await expect(page.locator('app-vault-sync-indicator').getByRole('status')).toHaveText('Your data is synced');
  },
);
