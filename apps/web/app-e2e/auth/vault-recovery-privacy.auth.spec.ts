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
  waitForRequestWindow,
} from './support/fixtures';
import { enterResetPin, forgotPin, submitResetWords } from './support/pin-reset';
import { saveShortPlan, shortSignup, useDeferredRecoveryFixture } from './support/short-signup';
import { pin as shortPin } from './support/welcome';

const pin = '048261';
const pinInput = (page: Page) => page.getByLabel('Your PIN', { exact: true });
const confirmation = (page: Page) => page.getByLabel('Repeat your PIN', { exact: true });
const wordsList = (page: Page) => page.locator('[data-vault-recovery-words]');

async function submitSetupPin(page: Page, label: 'Create PIN' | 'Confirm PIN' = 'Create PIN') {
  await page.getByRole('button', { name: label, exact: true }).click();

  await expect(wordsList(page)).toBeVisible({ timeout: 20_000 });
}

async function startSetup(page: Page) {
  await page.goto('/app/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN$/ }).click();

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

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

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

      await expect(peer).toHaveURL(/\/en\/home$/);

      await expect(peer.getByRole('heading', { name: 'Welcome back', exact: true })).toBeVisible();

      await peer.goto(page.url());

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await startVaultRecovery(peer);

      await peer.clock.install();

      const words = peer.getByLabel('Your 12 words', { exact: true });

      await expect(words).toHaveAttribute('translate', 'no');

      await peer.getByRole('button', { name: 'Use a PIN', exact: true }).or(pinInput(peer)).first().click();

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

    await expect(page.getByRole('status').filter({ hasText: 'Your backup setup expired.' })).toHaveText(
      'Your backup setup expired. Start backup setup again.',
    );

    await expect(page.getByRole('heading', { name: 'Enter your PIN', exact: true })).toBeVisible();

    await pinInput(page).fill(pin);

    await submitSetupPin(page, 'Confirm PIN');

    expect(page.url()).toBe(reserved);

    await saveRecoveryWords(page);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');
  },
);

async function saveHomeExpense(page: Page) {
  await useDeferredRecoveryFixture(page);

  const journey = await shortSignup(page, 'pin', 'en', false);
  const { copy } = journey;

  await saveShortPlan(page, journey);

  await page.getByRole('button', { name: copy.add, exact: true }).click();

  await page.getByLabel(copy.amount, { exact: true }).fill('85');

  await page.getByRole('button', { name: copy.save, exact: true }).click();

  await expect(page.getByRole('status').filter({ hasText: copy.saved })).toBeAttached();

  return copy;
}

async function openHomeRecoveryPin(page: Page, simulateIdle: boolean) {
  if (simulateIdle) {
    // Install before loading the app so signed requests never see the clock's initial epoch.
    await page.clock.install();
  }

  const copy = await saveHomeExpense(page);
  const reminder = page.locator('app-recovery-reminder');
  const viewWords = reminder.getByRole('button', { name: copy.viewWords, exact: true });
  const recoveryPin = reminder.getByLabel(copy.confirmPin, { exact: true });

  await viewWords.click();

  await recoveryPin.fill(shortPin);

  await expect(recoveryPin).toHaveValue(shortPin);

  return { viewWords, recoveryPin };
}

test.describe('Home recovery reminder', () => {
  test.use({ hasTouch: true });

  test('keeps recovery focused when a sync notice clears', { tag: '@recovery' }, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });

    const copy = await saveHomeExpense(page);
    const reminder = page.locator('app-recovery-reminder');
    const viewWords = reminder.getByRole('button', { name: copy.viewWords, exact: true });
    const recoveryPin = reminder.getByLabel(copy.confirmPin, { exact: true });
    const buttonCenter = () =>
      viewWords.evaluate((button) => {
        const rect = button.getBoundingClientRect();

        return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
      });

    await expect(viewWords).toBeVisible();

    await viewWords.evaluate((button) => button.scrollIntoView({ block: 'center', behavior: 'instant' }));

    await expect(viewWords).toBeInViewport({ ratio: 1 });

    const target = await buttonCenter();

    const pullRoute = '**/sync/pull';
    const notice = page.getByRole('status').filter({ hasText: 'The time to retry this change expired.' });
    const wakeSync = () =>
      page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));

    await waitForRequestWindow(10);

    await page.route(pullRoute, (route) => route.fulfill({ status: 409, json: { error: 'operation_expired' } }));

    try {
      await wakeSync();

      await expect(notice).toBeVisible();

      await expect(page.getByRole('button', { name: 'Sync data again' })).toBeVisible();

      await expect(viewWords).toBeVisible();

      const targetAfterNotice = await buttonCenter();

      expect(targetAfterNotice).toEqual(target);

      await page.touchscreen.tap(target.x, target.y);

      await expect(recoveryPin).toBeFocused();

      await expect(notice).toBeVisible();
    } finally {
      await page.unroute(pullRoute);
    }

    const [pull] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/sync/pull')),
      wakeSync(),
    ]);

    expect(pull.status()).toBe(200);

    await expect(notice).toHaveCount(0);

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    await expect(recoveryPin).toBeFocused();
  });
});

const privacyEvents = {
  pagehide: (page: Page) => hidePage(page, '#deferred-recovery-pin, [data-vault-recovery-words]'),
  idle: (page: Page) => page.clock.fastForward(300_000),
};

for (const [reason, interrupt] of Object.entries(privacyEvents)) {
  test(`clears the Home recovery PIN on ${reason}`, { tag: ['@recovery', '@welcome'] }, async ({ page }) => {
    const { recoveryPin } = await openHomeRecoveryPin(page, reason === 'idle');

    await interrupt(page);

    await expect(recoveryPin).toHaveCount(0);
  });

  test(`clears the Home recovery words on ${reason}`, { tag: ['@recovery', '@welcome'] }, async ({ page }) => {
    const { viewWords } = await openHomeRecoveryPin(page, reason === 'idle');
    const words = wordsList(page);

    await viewWords.click();

    await expect(words.locator('li')).toHaveCount(12, { timeout: 20_000 });

    await expect(words).toHaveAttribute('translate', 'no');

    await interrupt(page);

    await expect(words).toHaveCount(0);
  });
}

test(
  'keeps same-browser PIN reset material out of browser persistence and requests',
  { tag: ['@recovery', '@unlock-methods'] },
  async ({ page }) => {
    test.slow();

    const email = await signup(page);

    await startSetup(page);

    const words = await saveRecoveryWords(page);
    const newPin = '372658';

    await expect(page.locator('app-vault-sync-indicator [data-sync-status]')).toHaveText('Your data is synced');

    await page.reload();

    await forgotPin(page).click();

    const requestsWithSecrets: string[] = [];
    let telemetry = 0;

    page.on('request', (request) => {
      const url = new URL(request.url());
      const body = request.postData() ?? '';

      if (
        decodeURIComponent(request.url()).includes(words) ||
        [...url.searchParams.values()].includes(newPin) ||
        body.includes(words) ||
        body.includes(JSON.stringify(newPin))
      ) {
        requestsWithSecrets.push(request.method());
      }

      if (url.hostname.startsWith('vault.') && url.pathname.includes('/telemetry/')) {
        telemetry++;
      }
    });

    await submitResetWords(page, words, email);

    await expect(page.getByLabel('New PIN', { exact: true })).toBeVisible({ timeout: 20_000 });

    await page.getByLabel('New PIN', { exact: true }).fill(newPin);

    await hidePage(page, '#pin-reset-words, #pin-reset-new, #pin-reset-confirm');

    await expect(page.getByLabel('Your 12 words', { exact: true })).toHaveValue('');

    await submitResetWords(page, words);

    await enterResetPin(page, newPin);

    await expect(page.getByRole('status').filter({ hasText: 'Your new PIN is ready.' })).toBeVisible({
      timeout: 20_000,
    });

    const leaked = await page.evaluate(
      async ({ phrase, selectedPin }) => {
        const matches = (value: unknown) => {
          const serialized = JSON.stringify(value) ?? '';

          return serialized.includes(phrase) || serialized.includes(JSON.stringify(selectedPin));
        };

        const browserState = {
          local: { ...localStorage },
          session: { ...sessionStorage },
          state: history.state,
          url: location.href,
        };

        if (matches(browserState)) {
          return true;
        }

        const databases = await indexedDB.databases();

        for (const { name } of databases) {
          if (!name) {
            continue;
          }

          const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(name);

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });

          try {
            const stores = await Promise.all(
              [...database.objectStoreNames].map(
                (store) =>
                  new Promise<unknown[]>((resolve, reject) => {
                    const request = database.transaction(store).objectStore(store).getAll();

                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                  }),
              ),
            );

            if (stores.some(matches)) {
              return true;
            }
          } finally {
            database.close();
          }
        }

        return false;
      },
      { phrase: words, selectedPin: newPin },
    );

    expect(leaked).toBe(false);
    expect(requestsWithSecrets).toEqual([]);
    expect(telemetry).toBe(0);
  },
);
