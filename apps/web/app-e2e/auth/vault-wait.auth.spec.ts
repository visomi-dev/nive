import type { Page, Route } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';
import { setupPersonalVault, vaultSync } from './support/ledger';

const pin = '048261';
const resumeNotice = 'Syncing will continue in a moment.';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function openLockedPersonal(page: Page) {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await signup(page);

  await page.goto('/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await page.clock.install();

  await page.goto('/en/personal');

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
