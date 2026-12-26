import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { expectActionAligned } from './support/action-layout';
import {
  openVaultSecurity,
  address,
  completeAuthRequest,
  continueAfterSignup,
  expect,
  expectOneTimeCode,
  logout,
  passkeySignup,
  saveRecoveryWords,
  surfacePath,
  test,
  verifyPasskeySignup,
  virtualPasskey,
} from './support/fixtures';
import { openPersonal } from './support/ledger';
import { pinSignInOnlyProviders } from './support/sign-in-providers';

const offer = 'One more step: your vault';
const pin = '468012';

async function signupLayout(page: Page, descriptionText: string) {
  // The auth shell resolves the logo link after its first client render.
  await expect(page.getByRole('link', { name: 'Nive', exact: true })).toHaveAttribute(
    'href',
    surfacePath('site', '/en/'),
  );

  await page.evaluate(() => document.fonts.ready);

  return page.locator('#auth-main > section').evaluate((card, text) => {
    const banner = document.querySelector('app-auth-shell > div > header')!;
    const description = [...card.querySelectorAll('[data-signup-step] p')].find(
      (paragraph) => paragraph.textContent?.trim() === text,
    )!;
    const style = getComputedStyle(card);
    const bounds = card.getBoundingClientRect();
    const { y: bodyY, height: bodyHeight } = description.getBoundingClientRect();
    const buttons = Array.from(card.querySelectorAll('[data-signup-step] button'), (button) => {
      const { x, y, width, height } = button.getBoundingClientRect();

      return { name: button.textContent?.trim(), x, y, width, height };
    });

    return {
      gap: bounds.top - banner.getBoundingClientRect().bottom,
      lineHeight: getComputedStyle(description).lineHeight,
      contentWidth: card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      overflowing: document.documentElement.scrollWidth > window.innerWidth,
      body: { y: bodyY, height: bodyHeight },
      buttons,
    };
  }, descriptionText);
}

test('keeps the three sign-up steps aligned at 393px', { tag: '@sign-up' }, async ({ page, context }) => {
  await page.setViewportSize({ width: 393, height: 852 });

  await context.credentials.install();

  const email = address();

  await page.goto(surfacePath('auth', '/en/auth/sign-up'));

  await expect(page.locator('app-welcome-art[kind=account]')).toBeVisible();

  const first = await signupLayout(page, 'Your device will ask for your fingerprint, face or PIN.');

  await page.getByLabel('Email address', { exact: true }).fill(email);

  await page.getByRole('button', { name: 'Create with fingerprint or face', exact: true }).click();

  await expect(page.locator('app-welcome-art[kind=mail]')).toBeVisible();

  const second = await signupLayout(page, 'Enter the 6-digit code.');
  const input = page.getByLabel('Verification code', { exact: true });

  await expectOneTimeCode(input);

  const code = await readMailCode(email);

  await completeAuthRequest(page, 'email/verify', () => input.fill(`${code.slice(0, 3)} - ${code.slice(3)}`));

  await expect(page).toHaveURL(surfacePath('vault', '/en/vault/onboarding'));

  await expect(page.getByText('Step 3 of 3', { exact: true })).toHaveCount(0);

  await expect(page.locator('app-welcome-art[kind=passkey]')).toBeVisible();

  const createName = 'Create my passkey';
  const skipName = 'Not now';

  await expect(page.getByRole('button', { name: createName, exact: true })).toBeVisible();

  await expect(page.getByRole('button', { name: skipName, exact: true })).toBeVisible();

  const third = await signupLayout(page, 'Your data is encrypted on your device.');

  await expectActionAligned(
    page.getByRole('heading', { level: 1 }),
    page.getByRole('button', { name: skipName, exact: true }),
  );

  const { body } = third;
  const primary = third.buttons.find(({ name }) => name === createName);
  const secondary = third.buttons.find(({ name }) => name === skipName);

  expect(third.gap).toBeGreaterThan(0);
  expect(third.gap).toBeCloseTo(first.gap, 0);
  expect(third.gap).toBeCloseTo(second.gap, 0);
  expect(third.lineHeight).toBe(first.lineHeight);
  expect(third.lineHeight).toBe(second.lineHeight);
  expect(first.overflowing).toBe(false);
  expect(second.overflowing).toBe(false);
  expect(third.overflowing).toBe(false);
  expect(primary!.y - (body.y + body.height)).toBeGreaterThan(0);
  expect(secondary!.y - (primary!.y + primary!.height)).toBeGreaterThan(0);
  expect(primary!.width).toBeCloseTo(third.contentWidth, 0);
  expect(secondary!.width).toBeLessThan(third.contentWidth);
  expect(secondary!.height).toBeGreaterThanOrEqual(44);
  expect(primary!.x).toBeCloseTo(secondary!.x, 0);
});

async function setUpPin(page: Page) {
  await page.goto('/en/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  await page.getByRole('button', { name: /^Use a PIN$/ }).click();

  const localPin = page.getByLabel('Your PIN', { exact: true });
  const confirmation = page.getByLabel('Repeat your PIN', { exact: true });

  await expect(localPin).toHaveAttribute('autocomplete', 'off');

  await expect(confirmation).toHaveAttribute('autocomplete', 'off');

  await localPin.fill(pin);

  await confirmation.fill(pin);

  await page.getByRole('button', { name: 'Create PIN', exact: true }).click();

  await saveRecoveryWords(page);

  await expect(openPersonal(page)).toBeVisible();
}

test(
  'registers both passkeys, chains sign-in and opens an idle-locked vault without a second account sign-in',
  { tag: ['@sign-up', '@sign-in', '@vault-setup', '@vault-unlock'] },
  async ({ page, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Only the Chromium authenticator exposes PRF.
    test.skip(browserName !== 'chromium', 'Requires a virtual authenticator with PRF');
    const { credentialIds } = await virtualPasskey(page);

    await verifyPasskeySignup(page);

    await expect(page.getByRole('heading', { name: offer })).toBeVisible();

    await expect(page.getByText('Step 3 of 3', { exact: true })).toHaveCount(0);

    await expect(page.locator('app-welcome-art[kind=passkey]')).toBeVisible();

    await page.getByRole('button', { name: 'Create my passkey', exact: true }).click();

    await continueAfterSignup(page);

    const vaultKeys = await credentialIds('vault.nive.localhost');

    const accountKeys = await credentialIds('nive.localhost');

    expect(accountKeys).toHaveLength(1);
    expect(vaultKeys).toHaveLength(1);

    await page.goto('/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

    await saveRecoveryWords(page);

    await expect(openPersonal(page)).toBeVisible();

    const retainedKeys = await credentialIds('vault.nive.localhost');

    expect(retainedKeys).toEqual(vaultKeys);

    await pinSignInOnlyProviders(page);

    await logout(page);

    const documents: string[] = [];
    let accountAssertions = 0;
    let vaultAssertions = 0;

    page.on('request', (request) => {
      const { pathname } = new URL(request.url());

      if (request.isNavigationRequest()) {
        documents.push(pathname);
      } else if (pathname === '/auth/passkeys/authentication/verify') {
        accountAssertions++;
      } else if (pathname === '/api/vault/unlock-passkeys/authentication/verify') {
        vaultAssertions++;
      }
    });

    await page.addInitScript(() => {
      if (location.hostname !== 'vault.nive.localhost') {
        return;
      }

      const get = navigator.credentials.get.bind(navigator.credentials);

      navigator.credentials.get = async () => {
        navigator.credentials.get = get;
        document.documentElement.dataset['automaticUnlockDenied'] = 'true';

        throw new DOMException('Synthetic user activation requirement', 'NotAllowedError');
      };
    });

    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

    await expect(page.locator('html')).toHaveAttribute('data-automatic-unlock-denied', 'true');

    const unlock = page.getByRole('button', { name: 'Use a passkey', exact: true });

    await expect(unlock).toBeEnabled();

    expect(documents.filter((path) => !path.startsWith('/handoff/'))).toEqual(['/en/vault']);

    await page.evaluate(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);

      navigator.credentials.get = async () => {
        navigator.credentials.get = get;

        throw new DOMException('Synthetic cancellation', 'NotAllowedError');
      };
    });

    await unlock.click();

    await expect(unlock).toBeEnabled();

    expect(vaultAssertions).toBe(0);

    await page.clock.install();

    await unlock.click();

    await expect(openPersonal(page)).toBeVisible();

    const workspace = page.url();

    await openPersonal(page).click();

    await expect(page.locator('app-personal-index').getByRole('listitem')).toHaveCount(6);

    const menu = await openVaultSecurity(page);

    await expect(menu.getByRole('button', { name: 'Lock now', exact: true })).toBeVisible();

    await page.evaluate(() => history.go(-3));

    await expect(page).toHaveURL(workspace);

    await expect(openPersonal(page)).toBeVisible();

    expect([accountAssertions, vaultAssertions]).toEqual([1, 1]);

    await page.clock.fastForward(5 * 60_000 + 1);

    await expect(unlock).toBeEnabled();

    await unlock.click();

    await expect(openPersonal(page)).toBeVisible();

    expect([accountAssertions, vaultAssertions]).toEqual([1, 2]);
  },
);

async function cancelVaultPasskeyCreation(page: Page): Promise<void> {
  await page.evaluate(() => {
    navigator.credentials.create = () => Promise.reject(new DOMException('Synthetic cancellation', 'NotAllowedError'));
  });
}

const signupFallbacks = [
  { fallback: 'cancelled', button: 'Create my passkey', prepare: cancelVaultPasskeyCreation },
  { fallback: 'unsupported', button: 'Create my passkey', prepare: undefined },
  { fallback: 'skipped', button: 'Not now', prepare: undefined },
] as const;

for (const { fallback, button, prepare } of signupFallbacks) {
  test(
    `continues sign-up with a PIN when vault passkey enrollment is ${fallback}`,
    { tag: ['@sign-up', '@vault-setup'] },
    async ({ page, context }) => {
      // Playwright's virtual authenticator implements account WebAuthn on every engine and omits PRF.
      await context.credentials.install();

      await verifyPasskeySignup(page);

      await expect(page.getByRole('heading', { name: offer })).toBeVisible();

      await prepare?.(page);

      await page.getByRole('button', { name: button, exact: true }).click();

      await continueAfterSignup(page);

      await setUpPin(page);
    },
  );
}

test(
  'chains account passkey sign-in directly to the vault’s PIN fallback',
  { tag: ['@sign-in', '@vault-unlock'] },
  async ({ page, context }) => {
    await context.credentials.install();

    await passkeySignup(page);

    await setUpPin(page);

    await pinSignInOnlyProviders(page);

    await logout(page);

    await page.getByRole('button', { name: 'Sign in with a passkey', exact: true }).click();

    await expect(page).toHaveURL(/\/en\/vault\/unlock\?/, { timeout: 15_000 });

    await expect(page.getByRole('heading', { name: 'Unlock your vault', exact: true })).toBeVisible();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(openPersonal(page)).toBeVisible();
  },
);
