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

const immediateNavigation = [
  {
    direction: 'Home to Household',
    originPath: '/app/en/home',
    destination: 'Household',
    originReady: personalReady,
    destinationReady: householdReady,
  },
  {
    direction: 'Household to Home',
    originPath: '/app/en/household',
    destination: 'Home',
    originReady: householdReady,
    destinationReady: personalReady,
  },
];

for (const { direction, originPath, destination, originReady, destinationReady } of immediateNavigation) {
  test(`opens with one PIN when navigating immediately from ${direction}`, tags, async ({ page }) => {
    test.setTimeout(150_000);

    const journey = await shortSignup(page, 'pin', 'en', false);

    await saveShortPlan(page, journey);

    await createAndLockHousehold(page);

    const pin = pinField(page);

    await navigateWithinVault(page, originPath);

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

      await expect(originReady(page)).toBeVisible(householdSync);

      await primaryLink(page, destination).click();

      // The origin can finish opening the other vault before this click, so its PIN screen may never appear.
      await expect(pin.or(destinationReady(page)).first()).toBeVisible(householdSync);

      expect(held).toBe(true);
    } finally {
      release();
    }

    await expect(destinationReady(page)).toBeVisible(householdSync);

    await expect(pin).toHaveCount(0);
  });
}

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
