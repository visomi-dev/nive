import type { Page } from '@playwright/test';
import { readMailCode } from '@visomi-stack/dev-testing';

import { merchantShortcut } from './support/merchant-options';
import { expectActionAligned } from './support/action-layout';
import { enterEmail, enterSignup, signIn } from './support/combined-passkey';
import {
  openVaultSecurity,
  address,
  completeAuthRequest,
  expect,
  expectOneTimeCode,
  logout,
  saveRecoveryWords,
  surfacePath,
  test,
  createAccountPasskey,
  signup,
  virtualPasskey,
} from './support/fixtures';
import { openPersonal } from './support/ledger';
import { openOverviewShortcuts } from './support/more-options';

const pin = '468012';

async function signupLayout(page: Page, descriptionText: string) {
  // The auth shell resolves the logo link after its first client render.
  await expect(page.getByRole('link', { name: 'Nive', exact: true })).toHaveAttribute(
    'href',
    surfacePath('site', '/en/'),
  );

  await expect(page.getByRole('banner').locator('[data-theme-switcher]')).toBeEnabled();

  await expect(page.getByRole('main').getByRole('link', { name: 'Privacy', exact: true })).toBeVisible();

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

test(
  'keeps email proof and the first-passkey screen aligned at 393px',
  { tag: '@sign-up' },
  async ({ page, context }) => {
    await page.setViewportSize({ width: 393, height: 852 });

    await context.credentials.install();

    const email = address();

    await enterSignup(page);

    const first = await signupLayout(page, 'Use your email and your fingerprint, face or phone PIN.');

    await enterEmail(page, email);

    await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible();

    const second = await signupLayout(page, 'Enter the 6-digit code we sent to:');
    const input = page.getByLabel('Verification code', { exact: true });

    await expectOneTimeCode(input);

    const code = await readMailCode(email);

    await completeAuthRequest(page, 'email/verify', () => input.fill(`${code.slice(0, 3)} - ${code.slice(3)}`));

    await page.getByRole('button', { name: 'Use a PIN', exact: true }).click();

    await expect(page).toHaveURL(surfacePath('vault', '/app/en/welcome'));

    expect(first.gap).toBeGreaterThan(0);
    expect(second.gap).toBeCloseTo(first.gap, 0);
    expect(first.lineHeight).toBe(second.lineHeight);
    expect(first.overflowing).toBe(false);
    expect(second.overflowing).toBe(false);

    await page.goto('/app/en/vault/passkeys');

    await logout(page);

    await signup(page);

    await page.goto('/app/en/vault/passkeys/create');

    const setup = page.getByRole('button', { name: 'Confirm it’s you', exact: true });

    await expectActionAligned(
      page.getByRole('heading', { name: 'Create my passkey' }),
      page.getByRole('link', { name: 'Back to passkeys' }),
    );

    await expect(setup).toBeVisible();

    const bounds = await setup.boundingBox();

    expect(bounds!.height).toBeGreaterThanOrEqual(44);
  },
);

async function setUpPin(page: Page) {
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
  'uses one passkey for sign-in and opens an idle-locked vault without a second account sign-in',
  { tag: ['@sign-up', '@sign-in', '@vault-setup', '@vault-unlock'] },
  async ({ page, browserName }) => {
    // eslint-disable-next-line playwright/no-skipped-test -- Only the Chromium authenticator exposes PRF.
    test.skip(browserName !== 'chromium', 'Requires a virtual authenticator with PRF');
    const { credentialIds } = await virtualPasskey(page);

    const email = await signup(page);

    await createAccountPasskey(page, email, '/vault');

    const vaultKeys = await credentialIds();

    expect(vaultKeys).toHaveLength(1);

    await page.goto('/app/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

    await saveRecoveryWords(page);

    await expect(openPersonal(page)).toBeVisible();

    const retainedKeys = await credentialIds('www.nive.localhost');

    expect(retainedKeys).toEqual(vaultKeys);

    await logout(page);

    const documents: string[] = [];
    let accountAssertions = 0;
    let vaultAssertions = 0;

    page.on('request', (request) => {
      const { pathname } = new URL(request.url());

      if (request.isNavigationRequest()) {
        documents.push(pathname);
      } else if (pathname === '/api/auth/passkeys/combined/authentication/verify') {
        accountAssertions++;
      } else if (pathname === '/api/vault/unlock-passkeys/authentication/verify') {
        vaultAssertions++;
      }
    });

    await page.addInitScript(() => {
      const get = navigator.credentials.get.bind(navigator.credentials);

      navigator.credentials.get = (options) => {
        const publicKey = options?.publicKey;

        return publicKey ? get({ ...options, publicKey: { ...publicKey, extensions: {} } }) : get(options);
      };
    });

    await signIn(page, '/vault');

    const unlock = page.getByRole('button', { name: 'Use a passkey', exact: true });

    await expect(unlock).toBeEnabled();

    expect(documents.filter((path) => path.startsWith('/app/en/passkey/'))).toEqual(['/app/en/passkey/sign-in']);

    await page.evaluate(() => {
      const get = CredentialsContainer.prototype.get.bind(navigator.credentials);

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

    const index = page.locator('app-personal-index');

    const shortcuts = await openOverviewShortcuts(index, 'personal');

    await expect(shortcuts.getByRole('link')).toHaveCount(5 + merchantShortcut.labels.length);

    await page.keyboard.press('Escape');

    await expect(index.getByRole('link', { name: 'Add movement', exact: true })).toBeVisible();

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

    await expect(credentialIds()).resolves.toEqual(vaultKeys);
  },
);

async function trySetupWithPasskey(page: Page, email: string, fallback: string) {
  if (fallback === 'skipped') {
    await page.goto('/app/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    return;
  }

  await createAccountPasskey(page, email, '/vault');

  await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

  if (fallback === 'cancelled') {
    await page.evaluate(() => {
      navigator.credentials.get = () => Promise.reject(new DOMException('Synthetic cancellation', 'NotAllowedError'));
    });
  }

  await page.getByRole('button', { name: 'Use fingerprint or face', exact: true }).click();

  await expect(page.getByRole('button', { name: 'Use a PIN', exact: true })).toBeVisible();

  await expect(page.locator('app-pin-input')).toHaveCount(0);
}

for (const fallback of ['cancelled', 'unsupported', 'skipped'] as const) {
  test(
    `continues setup with an explicit PIN when passkey use is ${fallback}`,
    { tag: ['@sign-up', '@vault-setup'] },
    async ({ page, context }) => {
      await context.credentials.install();

      const email = await signup(page);

      await trySetupWithPasskey(page, email, fallback);

      await setUpPin(page);

      await expect(openPersonal(page)).toBeVisible();
    },
  );
}

test(
  'chains account passkey sign-in directly to the vault’s PIN fallback',
  { tag: ['@sign-in', '@vault-unlock'] },
  async ({ page, context }) => {
    await context.credentials.install();

    const email = await signup(page);

    await createAccountPasskey(page, email, '/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await setUpPin(page);

    await logout(page);

    await signIn(page, '/vault');

    await expect(page).toHaveURL(/\/en\/vault(?:\/unlock)?\?/, { timeout: 15_000 });

    await expect(page.getByRole('heading', { name: 'Unlock your vault', exact: true })).toBeVisible();

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(openPersonal(page)).toBeVisible();
  },
);
