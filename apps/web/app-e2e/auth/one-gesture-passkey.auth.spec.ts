/* eslint-disable playwright/no-skipped-test -- Requires Chromium CDP. */
import type { Page } from '@playwright/test';

import { button } from './support/combined-passkey';
import { address, expect, test, virtualPasskey } from './support/fixtures';
import { householdHome, householdSettings, householdSync } from './support/household';
import { holdHouseholdWrapperRead } from './support/household-opening';
import { navigateWithinVault } from './support/ledger';
import {
  createPasskeyHousehold,
  expectHousehold,
  householdPrf,
  observePrfRequests,
  personalPrf,
  signup,
} from './support/household-passkey';

const tags = { tag: ['@household', '@passkeys', '@vault-unlock'] };
const ledger = (page: Page) => page.locator('#household-view');
const personalReady = (page: Page) => button(page, 'Add expense');
const home = (page: Page) =>
  page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: 'Home', exact: true });
const unlockButton = (page: Page) => button(page, 'Unlock').or(button(page, 'Use a passkey')).first();

async function signupWithHousehold(page: Page) {
  await virtualPasskey(page);

  const requests = await observePrfRequests(page);

  await signup(page, address());

  await createPasskeyHousehold(page);

  return requests;
}

async function lockHousehold(page: Page) {
  await householdSettings(page, 'Household backup');

  await button(page, 'Lock household vault').click();

  await expect(unlockButton(page)).toBeEnabled(householdSync);
}

test.beforeEach(async ({ browserName, page }) => {
  test.skip(browserName !== 'chromium', 'Uses Chromium virtual passkeys');
  test.setTimeout(150_000);

  await page.setViewportSize({ width: 390, height: 844 });
});

test('opens both vaults from personal after a lock with one local assertion', tags, async ({ page }) => {
  const requests = await signupWithHousehold(page);

  await lockHousehold(page);

  requests.length = 0;

  const opening = await holdHouseholdWrapperRead(page);

  try {
    await navigateWithinVault(page, '/app/en/home');

    await expect(personalReady(page)).toBeVisible(householdSync);

    await opening.requested();

    await householdHome(page);

    await expect(page.locator('app-household')).toBeAttached();

    await navigateWithinVault(page, '/app/en/home');

    await expect(personalReady(page)).toBeVisible(householdSync);

    await householdHome(page);

    await expect(page.locator('app-household')).toBeAttached();
  } finally {
    await opening.release();
  }

  await expect(ledger(page)).toBeVisible(householdSync);

  expect(requests).toEqual([[personalPrf, householdPrf]]);
});

test('opens both vaults from personal after a reload with one local assertion', tags, async ({ page }) => {
  const requests = await signupWithHousehold(page);

  await home(page).click();

  await expect(personalReady(page)).toBeVisible(householdSync);

  requests.length = 0;

  await page.reload();

  await expect(personalReady(page)).toBeVisible(householdSync);

  await householdHome(page);

  await expect(ledger(page)).toBeVisible(householdSync);

  expect(requests).toEqual([[personalPrf, householdPrf]]);
});

test('opens both vaults from household after a lock with one local assertion', tags, async ({ page }) => {
  const requests = await signupWithHousehold(page);

  await lockHousehold(page);

  requests.length = 0;

  await unlockButton(page).click();

  await expect(page.locator('app-household-recovery')).toBeVisible(householdSync);

  await home(page).click();

  await expect(personalReady(page)).toBeVisible(householdSync);

  expect(requests).toEqual([[householdPrf, personalPrf]]);
});

test('opens both vaults from household after a reload with one local assertion', tags, async ({ page }) => {
  const requests = await signupWithHousehold(page);

  await expect(ledger(page)).toBeVisible(householdSync);

  requests.length = 0;

  await page.reload();

  await expect(ledger(page)).toBeVisible(householdSync);

  await home(page).click();

  await expect(personalReady(page)).toBeVisible(householdSync);

  expect(requests).toEqual([[householdPrf, personalPrf]]);
});

test('requests one local PRF input without a Household wrapper', tags, async ({ page }) => {
  await virtualPasskey(page);

  const requests = await observePrfRequests(page);

  await signup(page, address());

  requests.length = 0;

  await page.reload();

  await expect(personalReady(page)).toBeVisible(householdSync);

  expect(requests).toEqual([[personalPrf]]);
});

test('asks for Household later when a local assertion only returns Personal', tags, async ({ page }) => {
  await virtualPasskey(page);

  const requests = await observePrfRequests(page, 'second');

  await signup(page, address());

  await createPasskeyHousehold(page);

  await home(page).click();

  requests.length = 0;

  await page.reload();

  await expect(personalReady(page)).toBeVisible(householdSync);

  expect(requests).toEqual([[personalPrf, householdPrf]]);

  await householdHome(page);

  const unlock = unlockButton(page);

  await expect(unlock).toBeEnabled(householdSync);

  expect(requests).toEqual([[personalPrf, householdPrf]]);

  await unlock.click();

  await expectHousehold(page);

  expect(requests).toEqual([[personalPrf, householdPrf], [householdPrf]]);
});
