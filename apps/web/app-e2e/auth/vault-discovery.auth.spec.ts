import type { Page } from '@playwright/test';

import { authClientHeaders, expect, signup, surfacePath, test } from './support/fixtures';
import { ledgerAccount, publishLedgerAccount, setupPersonalVault } from './support/ledger';
import { pin } from './support/welcome';

const account = 'Synthetic account before returning';

async function setupReturningVault(page: Page): Promise<void> {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await signup(page);

  await page.goto('/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await publishLedgerAccount(page, account);
}

async function holdVaultDirectory(page: Page): Promise<() => void> {
  let release!: () => void;
  const responseHeld = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    '**/api/vault/workspaces?*',
    async (route) => {
      const response = await route.fetch();

      await responseHeld;

      await route.fulfill({ response });
    },
    { times: 1 },
  );

  return release;
}

async function expectQuietVaultDiscovery(page: Page, destination: string, action: string) {
  await page.addInitScript(() => {
    const watch = () => {
      const shell = document.querySelector('app-authenticated-layout app-shell');

      if (shell?.getClientRects().length) {
        document.documentElement.dataset['vaultShellWasVisible'] = 'true';
      }

      if (!document.querySelector('#vault-return-heading')?.getClientRects().length) {
        requestAnimationFrame(watch);
      }
    };

    requestAnimationFrame(watch);
  });

  const release = await holdVaultDirectory(page);
  const waiting = page.locator('[data-vault-return-waiting]');
  const brand = page.getByRole('main').getByRole('img', { name: 'Nive', exact: true });
  let waitingTop: number | undefined;

  try {
    const document = await page.goto(destination);
    const html = await document?.text();

    expect(html).toContain('data-vault-return-waiting');
    expect(html).toContain('vault-return-hidden');

    await expect(waiting).toHaveText('Loading page…');

    await expect(brand).toBeVisible();

    const box = await brand.boundingBox();

    waitingTop = box?.y;

    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toHaveCount(0);

    await expect(page.getByText('Here’s where your money stands today.', { exact: true })).toBeHidden();
  } finally {
    release();
  }

  const locked = page.getByRole('region', { name: 'Welcome back', exact: true });

  await expect(locked.getByRole('heading')).toBeFocused();

  const unlock =
    action === 'Your PIN'
      ? locked.getByRole('textbox', { name: action, exact: true })
      : locked.getByRole('link', { name: action, exact: true });

  await expect(unlock).toBeVisible();

  await expect(waiting).toHaveCount(0);

  const flash = await page.locator('html').getAttribute('data-vault-shell-was-visible');
  const lockBrand = await brand.boundingBox();

  expect(flash).toBeNull();
  expect(lockBrand?.y).toBe(waitingTop);
}

for (const path of ['/en/home', '/en/personal']) {
  test(
    `waits for ${path} vault discovery on both enrolled and new devices`,
    { tag: '@vault-unlock' },
    async ({ page, browser }) => {
      await setupReturningVault(page);

      const destination = surfacePath('vault', path);

      await expectQuietVaultDiscovery(page, destination, 'Your PIN');

      await expect(page).toHaveURL(destination);

      const storageState = await page.context().storageState();
      const fresh = await browser.newContext({
        storageState,
        extraHTTPHeaders: authClientHeaders(),
      });

      try {
        const newDevice = await fresh.newPage();

        await expectQuietVaultDiscovery(newDevice, destination, 'Use your 12 words');

        await expect(newDevice).toHaveURL(destination);
      } finally {
        await fresh.close();
      }
    },
  );
}

test('offers a retry when Home cannot discover the vault', { tag: '@vault-unlock' }, async ({ page }) => {
  await setupReturningVault(page);

  await page.route('**/api/vault/workspaces?*', (route) => route.fulfill({ status: 400 }), { times: 1 });

  await page.goto('/en/home');

  await expect(page.getByRole('status').filter({ hasText: 'Your data is unavailable right now.' })).toBeVisible();

  await expect(page.locator('[data-vault-return-waiting]')).toHaveCount(0);

  await page.getByRole('button', { name: 'Check vault again', exact: true }).click();

  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeFocused();

  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeVisible();

  await expect(page).toHaveURL('/en/home');

  const release = await holdVaultDirectory(page);

  try {
    await page.locator('app-sidebar').getByRole('link', { name: 'Personal finances', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Personal finances', exact: true })).toBeFocused();

    await expect(page.locator('[data-vault-return-waiting]')).toHaveCount(0);
  } finally {
    release();
  }

  await expect(ledgerAccount(page, account)).toBeVisible();
});
