import type { Page, Route } from '@playwright/test';

import {
  authClientHeaders,
  expect,
  expectNoVaultFrame,
  openVaultSecurity,
  signup,
  surfacePath,
  test,
} from './support/fixtures';
import { ledgerAccount, personalTopic, publishLedgerAccount, setupPersonalVault } from './support/ledger';
import { pin } from './support/welcome';

const account = 'Synthetic account before returning';

async function setupReturningVault(page: Page): Promise<void> {
  await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await publishLedgerAccount(page, account);
}

async function holdVaultDirectory(page: Page) {
  const directory = '**/api/vault/workspaces?*';
  let resume!: () => void;
  let requestStarted!: () => void;
  let handled: Promise<void> | undefined;
  const responseHeld = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const started = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  const respond = async (route: Route) => {
    requestStarted();
    const response = await route.fetch();

    await responseHeld;

    await route.fulfill({ response });
  };
  const hold = (route: Route) => (handled = respond(route));

  await page.route(directory, hold, { times: 1 });

  // Finish the held response, or stop waiting for one, before the journey can end.
  const release = async () => {
    resume();

    await (handled ?? page.unroute(directory, hold));
  };

  return { release, started };
}

async function expectQuietVaultDiscovery(page: Page, destination: string, action: string) {
  await page.addInitScript(() => {
    const frame = 'app-authenticated-layout app-shell, app-sidebar, nav[appUI="navbar"], app-vault-sync-indicator > *';

    const watch = () => {
      if ([...document.querySelectorAll(frame)].some((element) => element.getClientRects().length)) {
        document.documentElement.dataset['vaultShellWasVisible'] = 'true';
      }

      if (!document.querySelector('#vault-return-heading')?.getClientRects().length) {
        requestAnimationFrame(watch);
      }
    };

    requestAnimationFrame(watch);
  });

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1366, height: 768 },
  ]) {
    await page.setViewportSize(viewport);

    await expectStableVaultBrand(page, destination, action);
  }
}

async function expectStableVaultBrand(page: Page, destination: string, action: string) {
  const bootstrap = /\/app\/en\/main-[^/]+\.js$/;
  let startBootstrap!: () => void;
  const pendingBootstrap = new Promise<void>((resolve) => {
    startBootstrap = resolve;
  });

  await page.route(
    bootstrap,
    async (route) => {
      await pendingBootstrap;

      await route.continue();
    },
    { times: 1 },
  );

  const { release, started } = await holdVaultDirectory(page);
  const waiting = page.locator('[data-vault-return-waiting]');
  const brand = page.getByRole('main').getByRole('img', { name: 'Nive', exact: true });
  const brandPosition = async () => {
    // Every logo variant is visible until the stylesheet applies.
    await expect(brand).toHaveCount(1);

    await expect(brand).toBeVisible();

    return brand.evaluate(async (image: HTMLImageElement) => {
      await image.decode();

      const { x, y } = image.getBoundingClientRect();

      return { x, y };
    });
  };
  let position;

  try {
    const document = await page.goto(destination, { waitUntil: 'commit' });
    const html = await document?.text();

    expect(html).toContain('data-vault-return-waiting');
    expect(html).toContain('vault-return-hidden');

    const serverPosition = await brandPosition();

    position = serverPosition;

    startBootstrap();

    await started;

    await expect(waiting).toHaveText('Loading page…');

    const waitingPosition = await brandPosition();

    expect(waitingPosition).toEqual(position);

    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);

    await expectNoVaultFrame(page);

    await expect(page.getByText('Here’s where your money stands today.', { exact: true })).toBeHidden();
  } finally {
    startBootstrap();

    await release();
  }

  const locked = page.getByRole('region', { name: 'Welcome back', exact: true });

  await expect(locked.getByRole('heading')).toBeFocused();

  const unlock =
    action === 'Your PIN'
      ? locked.getByRole('textbox', { name: action, exact: true })
      : locked.getByRole('link', { name: action, exact: true });

  await expect(unlock).toBeVisible();

  await expect(waiting).toHaveCount(0);

  await expectNoVaultFrame(page);

  const flash = await page.locator('html').getAttribute('data-vault-shell-was-visible');

  expect(flash).toBeNull();
  const lockedPosition = await brandPosition();

  expect(lockedPosition).toEqual(position);
}

for (const path of ['/app/en/home', '/app/en/personal']) {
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

test(
  'keeps Menu available and waits before showing Security on a locked device',
  { tag: ['@vault-unlock', '@shell'] },
  async ({ page }) => {
    await setupReturningVault(page);

    await page.goto('/app/en/menu');

    await expect(page.getByRole('heading', { level: 1, name: 'Menu', exact: true })).toBeVisible();

    await expect(page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link')).toHaveText([
      'Home',
      'Personal',
      'Household',
      'Menu',
    ]);

    const destination = surfacePath('vault', '/app/en/menu/security');

    await expectQuietVaultDiscovery(page, destination, 'Your PIN');

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(page.getByRole('heading', { level: 1, name: 'Security', exact: true })).toBeFocused();

    await expect(page).toHaveURL(destination);
  },
);

test(
  'waits for vault discovery before resuming the assistant setup',
  { tag: ['@vault-unlock', '@onboarding-agent'] },
  async ({ page }) => {
    await setupReturningVault(page);

    const destination = surfacePath('vault', '/app/en/welcome/agent?signIn=1');

    await expectQuietVaultDiscovery(page, destination, 'Your PIN');

    await page.getByLabel('Your PIN', { exact: true }).fill(pin);

    await expect(
      page.getByRole('heading', { level: 1, name: 'Sign in with your AI assistant', exact: true }),
    ).toBeVisible();

    await expect(page).toHaveURL(destination);
  },
);

test('offers a retry when Home cannot discover the vault', { tag: '@vault-unlock' }, async ({ page }) => {
  await setupReturningVault(page);

  await page.route('**/api/vault/workspaces?*', (route) => route.fulfill({ status: 400 }), { times: 1 });

  await page.goto('/app/en/home');

  await expect(page.getByRole('status').filter({ hasText: 'We couldn’t load your data.' })).toBeVisible();

  await expect(page.locator('[data-vault-return-waiting]')).toHaveCount(0);

  const retry = await holdVaultDirectory(page);

  try {
    await page.getByRole('button', { name: 'Try loading again', exact: true }).click();

    await retry.started;

    await expect(page.locator('[data-vault-return-waiting]')).toBeVisible();

    await expectNoVaultFrame(page);
  } finally {
    await retry.release();
  }

  await expect(page.getByRole('heading', { name: 'Welcome back', exact: true })).toBeFocused();

  await page.getByLabel('Your PIN', { exact: true }).fill(pin);

  await expect(page.getByRole('heading', { name: 'Home', exact: true })).toBeFocused();

  await expect(page).toHaveURL('/app/en/home');

  const personal = await holdVaultDirectory(page);

  try {
    await page
      .getByRole('navigation', { name: 'Primary navigation' })
      .getByRole('link', { name: 'Personal', exact: true })
      .click();

    await expect(page.getByRole('heading', { name: 'Personal', exact: true })).toBeFocused();

    await expect(page.locator('[data-vault-return-waiting]')).toHaveCount(0);
  } finally {
    await personal.release();
  }

  await personalTopic(page, 'accounts');

  await expect(ledgerAccount(page, account)).toBeVisible();

  const settings = await holdVaultDirectory(page);

  try {
    const security = await openVaultSecurity(page);

    await settings.started;

    await expect(security.getByRole('heading', { level: 1, name: 'Security', exact: true })).toBeFocused();

    await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();

    await expect(page.locator('[data-vault-return-waiting]')).toHaveCount(0);
  } finally {
    await settings.release();
  }

  await expect(page.getByRole('button', { name: 'Lock now', exact: true })).toBeVisible();
});
