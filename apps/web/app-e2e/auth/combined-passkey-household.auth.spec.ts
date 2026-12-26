/* eslint-disable playwright/no-skipped-test -- Requires Chromium CDP and an enabled combined cohort. */

import type { Locator, Page } from '@playwright/test';

import {
  button,
  enterEmail,
  enterSignup,
  finishPrfSignup,
  mode,
  signIn,
  verifyEmail,
} from './support/combined-passkey';
import {
  address,
  authClientHeaders,
  expect,
  logout,
  surfacePath,
  test,
  virtualPasskey,
  waitForRequestWindow,
} from './support/fixtures';
import {
  createHousehold,
  householdHome,
  householdPin,
  householdSettings,
  householdSync,
  openHousehold,
} from './support/household';
import { openPersonal, vaultSync } from './support/ledger';
import { completeShortPin, confirmShortBackup, saveShortPlan, shortSignup } from './support/short-signup';

const ledger = (page: Page) => page.locator('#household-view');
const pin = (page: Page) => page.getByLabel('Your PIN', { exact: true });
const tags = { tag: ['@household', '@passkeys', '@vault-unlock'] };

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Uses Chromium virtual passkeys');
});

async function signup(page: Page, email: string, prf: 'normal' | 'assertion-only' | 'none' = 'normal') {
  await enterSignup(page);

  if (prf === 'assertion-only') {
    await page.evaluate(() => {
      const create = navigator.credentials.create.bind(navigator.credentials);

      navigator.credentials.create = async (options) => {
        const created = await create(options);
        const credential = created as PublicKeyCredential | null;

        if (credential) {
          // Chromium still creates and asserts the real credential.
          credential.getClientExtensionResults = () => ({ prf: { enabled: true } });
        }

        return credential;
      };
    });
  }

  await enterEmail(page, email);

  await verifyEmail(page, email);

  if (prf === 'none') {
    await button(page, 'Use the same passkey').click();

    await expect(page.getByText('Use your passkey to sign in and a PIN to unlock your vault.')).toBeVisible();

    await button(page, 'Use a PIN').click();

    await completeShortPin(page, 'en');
  } else {
    if (prf === 'assertion-only') {
      await expect(button(page, 'Use the same passkey')).toBeVisible();
    }

    await finishPrfSignup(page);
  }

  await button(page, 'See my plan').click();

  if (prf !== 'none') {
    await button(page, 'Use fingerprint or face').click();

    await confirmShortBackup(page, 'en');
  }

  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible(householdSync);
}

async function createPasskeyHousehold(page: Page) {
  await householdHome(page);

  await button(page, 'Create Household').click();

  await button(page, 'Use fingerprint or face').click();

  await page.getByLabel('Display name', { exact: true }).fill('Synthetic owner');

  await page.getByLabel('Household currency').selectOption('MXN');

  await button(page, 'Save household details').click();

  await expectHousehold(page);
}

async function expectHousehold(page: Page) {
  await expect(ledger(page)).toBeVisible(householdSync);

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
}

async function signOut(page: Page) {
  await page.context().setExtraHTTPHeaders(authClientHeaders());

  await logout(page);
}

async function returnToPersonal(page: Page, reload = false) {
  await signOut(page);

  await signIn(page);

  await expect(openPersonal(page)).toBeVisible(householdSync);

  if (reload) {
    await page.reload();
  }
}

async function continueIfPrompted(page: Page, ready: Locator) {
  const passkey = button(page, 'Use your passkey');

  await expect(ready.or(passkey).first()).toBeVisible(householdSync);

  const prompted = await passkey.isVisible();

  if (prompted) {
    await passkey.click();
  }
}

test(
  'opens Household after ordinary passkey sign-in and offers a retry when membership verification fails',
  tags,
  async ({ page }) => {
    const journey = await shortSignup(page, 'passkey', 'en', false);

    await saveShortPlan(page, journey);

    await createPasskeyHousehold(page);

    await signOut(page);

    await page.goto(surfacePath('auth', '/en/auth/sign-in'));

    await button(page, 'Sign in with a passkey').click();

    await expect(page.getByRole('heading', { name: /^(Vaults|Personal vault)$/ })).toBeVisible(householdSync);

    await householdHome(page);

    await expectHousehold(page);

    const devices = '**/domains/private-resources/devices';
    let verifications = 0;

    await page.route(devices, async (route) => {
      const response = await route.fetch();
      const roster = await response.json();

      if (roster.household === true) {
        verifications++;

        await route.fulfill({ response, json: {} });
      } else {
        await route.fulfill({ response });
      }
    });

    await page.context().setExtraHTTPHeaders(authClientHeaders());

    await page.reload();

    await expect(page.getByRole('status').filter({ hasText: /couldn’t open your vault/i })).toBeVisible();

    await expect(ledger(page)).toHaveCount(0);

    await expect(button(page, 'Unlock')).toBeEnabled();

    expect(verifications).toBe(1);

    await page.unroute(devices);

    await button(page, 'Unlock').click();

    await expectHousehold(page);
  },
);

test.describe('combined sign-up', () => {
  test.beforeEach(() => {
    test.skip(mode === 'off', 'Requires SINGLE_PASSKEY_SIGNUP=preview or on');
  });

  for (const scenario of ['return', 'reload', 'creation without PRF'] as const) {
    test(`opens Household with the combined passkey on ${scenario}`, tags, async ({ page }) => {
      const { credentialIds } = await virtualPasskey(page);

      await signup(page, address(), scenario === 'creation without PRF' ? 'assertion-only' : 'normal');

      const registered = await credentialIds();

      expect(registered).toHaveLength(1);

      await createPasskeyHousehold(page);

      await returnToPersonal(page, scenario === 'reload');

      await householdHome(page);

      await expectHousehold(page);

      const remaining = await credentialIds();

      expect(remaining).toEqual(registered);
    });
  }

  test(
    'opens an invited Household after joining and after returning',
    tags,
    async ({ page: owner, browser, baseURL }) => {
      test.setTimeout(90_000);

      await virtualPasskey(owner);

      await signup(owner, address());

      await householdHome(owner);

      await createHousehold(owner);

      const context = await browser.newContext({ baseURL, extraHTTPHeaders: authClientHeaders() });

      try {
        const member = await context.newPage();
        const { credentialIds } = await virtualPasskey(member);
        const email = address();
        const name = 'Synthetic invited member';

        await signup(member, email);

        const registered = await credentialIds();

        expect(registered).toHaveLength(1);

        await householdSettings(owner, 'Invitations');

        await waitForRequestWindow(25);

        await owner.getByLabel('Invitee email address').fill(email);

        await owner.getByLabel('Invitee display name').fill(name);

        await button(owner, 'Create invitation').click();

        const url = await owner.getByLabel('Invitation link').inputValue();

        await button(owner, 'Close invitation link').click();

        await member.goto(url);

        await button(member, 'Accept invitation').click();

        await button(member, 'Use fingerprint or face').click();

        const code = member.getByTestId('household-pairing-code');

        await continueIfPrompted(member, code);

        await expect(code).toHaveText(/^\d{4} \d{4}$/, householdSync);

        await button(owner, 'Refresh members and invitations').click();

        await owner
          .getByRole('listitem')
          .filter({ hasText: name })
          .getByRole('button', { name: 'Review enrollment' })
          .click();

        const pairingCode = await code.innerText();

        await owner.getByLabel('Pairing code').fill(pairingCode);

        await owner
          .getByRole('region', { name: `Approve ${name}’s device` })
          .getByLabel('Household PIN')
          .fill(householdPin);

        await button(owner, 'Approve device').click();

        await expect(
          owner.getByText('You approved the device. Ask the invitee to finish linking it.', { exact: true }),
        ).toBeVisible(householdSync);

        await button(member, 'Finish joining').click();

        await continueIfPrompted(member, ledger(member));

        await expectHousehold(member);

        await returnToPersonal(member);

        await householdHome(member);

        await expectHousehold(member);

        const remaining = await credentialIds();

        expect(remaining).toEqual(registered);
      } finally {
        await context.close();
      }
    },
  );

  test('uses the sign-in passkey and a Household PIN without PRF', tags, async ({ page }) => {
    const { credentialIds } = await virtualPasskey(page, false);

    await signup(page, address(), 'none');

    const registered = await credentialIds();

    expect(registered).toHaveLength(1);

    await householdHome(page);

    await createHousehold(page);

    await signOut(page);

    await signIn(page);

    await pin(page).fill(householdPin);

    await expect(openPersonal(page)).toBeVisible(householdSync);

    await householdHome(page);

    await openHousehold(page, householdPin);

    const remaining = await credentialIds();

    expect(remaining).toEqual(registered);
  });
});
