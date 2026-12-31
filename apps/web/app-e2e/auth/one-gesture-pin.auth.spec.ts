import type { Page } from '@playwright/test';

import { expect, test } from './support/fixtures';
import {
  createHousehold,
  householdHome,
  householdPin,
  householdSettings,
  householdSync,
  localPin,
} from './support/household';
import { holdHouseholdWrapperRead } from './support/household-opening';
import { lockPersonalVault, navigateWithinVault, vaultSync } from './support/ledger';
import { confirmShortBackup, saveShortPlan, shortSignup } from './support/short-signup';

const tags = { tag: ['@household', '@vault-unlock', '@unlock-methods'] };
const personalReady = (page: Page) => page.getByRole('button', { name: 'Add expense', exact: true });
const householdReady = (page: Page) => page.locator('#household-view');
const pinField = (page: Page) => page.getByLabel('Your PIN', { exact: true });
const primaryLink = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name, exact: true });

async function createAndLockHousehold(page: Page) {
  await householdHome(page);

  await createHousehold(page);

  await householdSettings(page, 'Household backup');

  await page.getByRole('button', { name: 'Lock household vault', exact: true }).click();

  await expect(pinField(page)).toBeVisible(householdSync);
}

async function prepareLockedVaults(page: Page) {
  const journey = await shortSignup(page, 'pin', 'en', false);

  await saveShortPlan(page, journey);

  await createAndLockHousehold(page);
}

async function startHeldHousehold(page: Page) {
  await prepareLockedVaults(page);

  await navigateWithinVault(page, '/app/en/home');

  const pin = pinField(page);

  await expect(pin).toBeEnabled(householdSync);

  const opening = await holdHouseholdWrapperRead(page);

  try {
    await pin.fill(householdPin);

    await expect(personalReady(page)).toBeVisible(householdSync);

    await opening.requested();

    await householdHome(page);

    await expect(page.locator('app-household')).toBeAttached();
  } catch (error) {
    await opening.release();

    throw error;
  }

  return opening;
}

test('opens with one PIN when navigating immediately from Home to Household', tags, async ({ page }) => {
  test.setTimeout(150_000);

  const opening = await startHeldHousehold(page);

  await opening.release();

  await expect(householdReady(page)).toBeVisible(householdSync);

  await expect(pinField(page)).toHaveCount(0);
});

test('returns to one PIN prompt when the shared Household wrapper read fails', tags, async ({ page }) => {
  test.setTimeout(150_000);

  const opening = await startHeldHousehold(page);

  await opening.release(true);

  const pin = pinField(page);

  await expect(pin).toHaveCount(1);

  await expect(pin).toBeEnabled(householdSync);

  await expect(pin).not.toHaveAttribute('aria-invalid', 'true');

  await pin.fill(householdPin);

  await expect(householdReady(page)).toBeVisible(householdSync);
});

test(
  'keeps Household data hidden and closes custody when membership verification denies access',
  tags,
  async ({ page }) => {
    test.setTimeout(150_000);

    const opening = await startHeldHousehold(page);
    const rendered = await page.evaluateHandle(() => {
      const state = { ledger: false };
      const observer = new MutationObserver(() => {
        state.ledger ||= document.querySelector('#household-view') !== null;
      });

      observer.observe(document.body, { subtree: true, childList: true });

      return state;
    });

    await page.route(opening.devices, (route) => route.fulfill({ status: 403, json: { code: 'scope_access_denied' } }));

    const denied = page.waitForResponse(
      (response) => response.url().endsWith(opening.devices.slice(2)) && response.status() === 403,
    );

    await opening.release();

    await denied;

    await expect(pinField(page)).toBeEnabled(householdSync);

    const showedLedger = await rendered.evaluate(({ ledger }) => ledger);

    expect(showedLedger).toBe(false);

    await page.unroute(opening.devices);

    await navigateWithinVault(page, '/app/en/household/expenses');

    await expect(pinField(page)).toBeEnabled(householdSync);

    await expect(householdReady(page)).toHaveCount(0);
  },
);

test('opens with one PIN when navigating immediately from Household to Home', tags, async ({ page }) => {
  test.setTimeout(150_000);

  await prepareLockedVaults(page);

  const pin = pinField(page);

  await navigateWithinVault(page, '/app/en/household');

  await expect(pin).toBeEnabled(householdSync);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held = false;

  await page.route(
    /\/api\/vault\/workspaces\?/,
    async (route) => {
      held = true;
      const response = await route.fetch();

      await gate;

      await route.fulfill({ response });
    },
    { times: 1 },
  );

  try {
    await pin.fill(householdPin);

    await expect(householdReady(page)).toBeVisible(householdSync);

    await primaryLink(page, 'Home').click();

    // The origin can finish opening the other vault before this click, so its PIN screen may never appear.
    await expect(pin.or(personalReady(page)).first()).toBeVisible(householdSync);

    expect(held).toBe(true);
  } finally {
    release();
  }

  await expect(personalReady(page)).toBeVisible(householdSync);

  await expect(pin).toHaveCount(0);
});

async function unlockPersonalAndVisitHousehold(page: Page, personalPin: string) {
  const journey = await shortSignup(page, 'pin', 'en', false, async (signupPage, locale) => {
    await pinField(signupPage).fill(personalPin);

    await signupPage.getByLabel('Repeat your PIN', { exact: true }).fill(personalPin);

    await signupPage.getByRole('button', { name: 'Create PIN', exact: true }).click();

    await confirmShortBackup(signupPage, locale);
  });

  await saveShortPlan(page, journey);

  await createAndLockHousehold(page);

  await navigateWithinVault(page, '/app/en/home');

  await pinField(page).fill(personalPin);

  await expect(personalReady(page)).toBeVisible(householdSync);

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);

  await householdHome(page);
}

async function expectSecurityLockClosesBothVaults(page: Page) {
  await primaryLink(page, 'Home').click();

  await expect(personalReady(page)).toBeVisible(householdSync);

  await lockPersonalVault(page, { stayInSecurity: true });

  await expect(pinField(page)).toBeVisible(householdSync);

  await navigateWithinVault(page, '/app/en/household');

  await expect(pinField(page)).toBeVisible(householdSync);
}

test('opens Personal then Household with the same PINs', tags, async ({ page }) => {
  test.setTimeout(150_000);

  await unlockPersonalAndVisitHousehold(page, householdPin);

  await expect(householdReady(page)).toBeVisible(householdSync);

  await expectSecurityLockClosesBothVaults(page);
});

test('opens Personal then Household with different PINs', tags, async ({ page }) => {
  test.setTimeout(150_000);

  await unlockPersonalAndVisitHousehold(page, localPin);

  const pin = pinField(page);

  await expect(pin).toBeEnabled(householdSync);

  await expect(pin).not.toHaveAttribute('aria-invalid', 'true');

  await pin.fill(householdPin);

  await expect(householdReady(page)).toBeVisible(householdSync);

  await expectSecurityLockClosesBothVaults(page);
});
