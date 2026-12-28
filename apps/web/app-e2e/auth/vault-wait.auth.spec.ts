import type { Page, Route } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import {
  authClientHeaders,
  completeAuthRequest,
  expect,
  expectLockedHome,
  passwordStart,
  signup,
  test,
} from './support/fixtures';
import { createHousehold } from './support/household';
import { openPersonalVaultDetails, setupPersonalVault, vaultSync } from './support/ledger';

const pin = '048261';
const resumeNotice = 'Syncing will continue in a moment.';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function openLockedPersonal(page: Page) {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await page.clock.install();

  await page.goto('/app/en/personal');

  const input = page.getByLabel('Your PIN', { exact: true });

  await expect(input).toBeEnabled();

  return input;
}

async function limitOnce(route: Route) {
  await route.fulfill({ status: 429, headers: { 'retry-after': '60' }, json: { error: 'rate_limited' } });
}

test(
  'pauses PIN unlock and lets the person retry after the wait',
  { tag: ['@vault-unlock', '@personal'] },
  async ({ page }) => {
    const input = await openLockedPersonal(page);
    const url = page.url();
    const roster = /\/api\/vault\/.*\/devices$/;
    let reads = 0;

    page.on('request', (request) => {
      if (roster.test(request.url())) {
        reads++;
      }
    });

    await page.route(roster, limitOnce, { times: 1 });

    await input.fill(pin);

    await expect(page.getByRole('status').filter({ hasText: 'Wait a moment and try again.' })).toBeVisible();

    await expect(page.getByText('Unlocking your vault…', { exact: true })).toHaveCount(0);

    await expect(input).toBeDisabled();

    await expect(input).not.toHaveAttribute('aria-invalid', 'true');

    await expect(page).toHaveURL(url);

    await page.clock.fastForward(60_000);

    await expect(input).toBeEnabled();

    await expect(page.getByRole('status').filter({ hasText: 'Try unlocking again.' })).toBeVisible();

    expect(reads).toBe(1);

    await input.fill(pin);

    await expect(page.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible();

    await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toHaveCount(0);

    await expect(page).toHaveURL(url);
  },
);

test(
  'shows the wait during sync and Household discovery, then continues automatically',
  {
    tag: ['@sync', '@household', '@personal'],
  },
  async ({ page }) => {
    const input = await openLockedPersonal(page);

    await page.route('**/sync/pull', limitOnce, { times: 1 });

    await input.fill(pin);

    await expect(vaultSync(page)).toHaveText(resumeNotice);

    await expect(vaultSync(page)).toBeVisible();

    await page.clock.fastForward(60_000);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.route(/\/api\/vault\/workspaces(?:\?|$)/, limitOnce, { times: 1 });

    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: 'Household', exact: true })
      .click();

    const opening = page.locator('[data-vault-return-waiting]');

    await expect(opening).toHaveText(resumeNotice);

    await expect(opening).toBeVisible();

    await page.clock.fastForward(60_000);

    await expect(page.getByRole('heading', { name: 'Household', exact: true })).toBeVisible();

    await expect(opening).toHaveCount(0);
  },
);

test(
  'shows the wait while reopening vault access after pairing',
  { tag: ['@sync', '@vault-unlock'] },
  async ({ page }) => {
    const input = await openLockedPersonal(page);

    await input.fill(pin);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await openPersonalVaultDetails(page);

    await page.getByRole('link', { name: 'Link a device', exact: true }).click();

    await page.route(/\/api\/vault\/.*\/devices$/, limitOnce, { times: 1 });

    await page.getByRole('link', { name: 'Back to your vault', exact: true }).click();

    await expect(vaultSync(page)).toHaveText(resumeNotice);

    await expect(vaultSync(page)).toBeVisible();

    await page.clock.fastForward(60_000);

    await expect(vaultSync(page)).not.toHaveText(resumeNotice);

    await page.getByRole('link', { name: 'Devices', exact: true }).click();

    await expect(page.getByRole('list', { name: 'Devices', exact: true }).getByRole('listitem')).toContainText(
      'This device',
    );
  },
);

test(
  'continues into recovery after the account check waits',
  { tag: ['@vault-unlock', '@sync'] },
  async ({ browser, page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await openPersonalVaultDetails(page);

    const fresh = await browser.newContext({
      viewport: { width: 390, height: 844 },
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await fresh.newPage();

      await passwordStart(peer, email);

      const code = await readMailCode(email);

      await completeAuthRequest(peer, 'password/verify', () =>
        peer.getByLabel('Verification code', { exact: true }).fill(code),
      );

      await expectLockedHome(peer);

      await peer.clock.install();

      await peer.goto(page.url());

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await peer.route('**/recovery-authentication', limitOnce, { times: 1 });

      await peer.getByRole('button', { name: 'Recover your vault', exact: true }).click();

      await expect(vaultSync(peer)).toHaveText('We’ll continue in a moment.');

      await expect(vaultSync(peer)).toBeVisible();

      const words = peer.getByLabel('Your 12 words', { exact: true });

      await expect(words).toHaveCount(0);

      await peer.clock.fastForward(60_000);

      await expect(words).toBeVisible();

      await expect(vaultSync(peer)).not.toHaveText('We’ll continue in a moment.');
    } finally {
      await fresh.close();
    }
  },
);

test(
  'keeps a Household expense while its upload waits and saves it once',
  { tag: ['@sync', '@household'] },
  async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await page.goto('/app/en/household');

    await createHousehold(page);

    await page.getByRole('link', { name: 'Add expense', exact: true }).click();

    const amount = page.getByLabel('Amount', { exact: true });
    const description = page.getByLabel('Description', { exact: true });
    const save = page.getByRole('button', { name: 'Save transaction', exact: true });
    const expense = 'Synthetic expense through the wait';

    await amount.fill('15.00');

    await description.fill(expense);

    await page.clock.install();

    await page.route('**/sync/push', limitOnce, { times: 1 });

    await save.click();

    await expect(vaultSync(page)).toHaveText(resumeNotice);

    await expect(description).toHaveValue(expense);

    await expect(save).toHaveAttribute('aria-busy', 'true');

    await page.clock.fastForward(60_000);

    await expect(save).toBeHidden();

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await page.getByRole('main').getByRole('link', { name: 'Household', exact: true }).click();

    await expect(page.getByText(expense, { exact: true })).toHaveCount(1);
  },
);
