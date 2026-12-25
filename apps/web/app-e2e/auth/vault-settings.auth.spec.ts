import { readMailCode } from '@visomi-stack/dev-testing';

import {
  authClientHeaders,
  expect,
  openVaultSecurity,
  password,
  surfacePath,
  test,
  waitForRequestWindow,
} from './support/fixtures';
import { createHousehold, householdHome, householdSync } from './support/household';
import { saveShortPlan, shortSignup } from './support/short-signup';
import { pin } from './support/welcome';

test(
  'opens legacy vault settings and keeps each vault’s devices on its own mobile screen',
  { tag: ['@vault-unlock', '@household', '@shell'] },
  async ({ page }) => {
    test.slow();

    const journey = await shortSignup(page, 'pin', 'en', false);

    await saveShortPlan(page, journey);

    await page.setViewportSize({ width: 320, height: 844 });

    for (const [fragment, screen, title] of [
      ['vault-access-heading', 'devices', 'Devices'],
      ['vault-backup', 'words', 'Your 12 words'],
    ]) {
      await waitForRequestWindow();

      await page.goto(`/en/vault?open=personal#${fragment}`);

      await expect(page).toHaveURL(`/en/vault/${screen}/unlock?open=personal`, householdSync);

      await page.getByLabel('Your PIN', { exact: true }).fill(pin);

      await expect(page).toHaveURL(`/en/vault/${screen}?open=personal`, householdSync);

      await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeFocused(householdSync);

      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    }

    await expect(page.getByText('Backup ready', { exact: true })).toBeVisible();

    await expect(
      page.getByRole('button', { name: /^12 saved words [A-Z][a-z]{2} \d{1,2}, \d{4} Replace$/ }),
    ).toBeVisible();

    await householdHome(page);

    await createHousehold(page);

    const main = page.getByRole('main');

    await main.getByRole('link', { name: 'Household settings', exact: true }).click();

    await main.getByRole('link', { name: 'Devices', exact: true }).click();

    await expect(page).toHaveURL('/en/household/settings/devices');

    await expect(main.getByText('Household vault', { exact: true })).toBeVisible();

    const householdLink = main.getByRole('link', { name: 'Link a device', exact: true });

    await expect(householdLink).toHaveAttribute('href', /[?&]kind=family(?:&|$)/);

    await waitForRequestWindow();

    await openVaultSecurity(page);

    await main.getByRole('link', { name: 'Devices', exact: true }).click();

    await expect(main.getByText('Personal vault', { exact: true })).toBeVisible();

    await expect(main.getByRole('list', { name: 'Devices' }).getByRole('listitem')).toHaveCount(1);

    await expect(main.getByRole('listitem')).toHaveText('This device');

    const personalLink = main.getByRole('link', { name: 'Link a device', exact: true });

    await expect(personalLink).not.toHaveAttribute('href', /[?&]kind=family(?:&|$)/);

    const rowHeight = await personalLink.boundingBox();

    expect(rowHeight?.height).toBeGreaterThanOrEqual(44);
  },
);

test(
  'returns to your words through the signed-out legacy backup link',
  { tag: '@vault-unlock' },
  async ({ page, browser }) => {
    test.slow();

    const journey = await shortSignup(page, 'pin', 'en', false);

    await saveShortPlan(page, journey);

    const fresh = await browser.newContext({ extraHTTPHeaders: authClientHeaders() });

    try {
      const other = await fresh.newPage();

      await other.goto(surfacePath('vault', '/en/vault?open=personal#vault-backup'));

      await other.getByRole('link', { name: 'Sign in with a password', exact: true }).click();

      await other.getByLabel('Email address', { exact: true }).fill(journey.email);

      await other.getByLabel('Password', { exact: true }).fill(password);

      await other.getByRole('button', { name: 'Sign in', exact: true }).click();

      await expect(other.getByRole('heading', { name: 'Confirm your sign-in', exact: true })).toBeVisible();

      const code = await readMailCode(journey.email);

      await other.getByLabel('Verification code', { exact: true }).fill(code);

      await expect(other).toHaveURL(surfacePath('vault', '/en/vault/words'), householdSync);

      await expect(other.getByRole('heading', { name: 'Your 12 words', level: 1, exact: true })).toBeVisible();

      await expect(other.getByText('Backup ready', { exact: true })).toBeVisible();
    } finally {
      await fresh.close();
    }
  },
);
