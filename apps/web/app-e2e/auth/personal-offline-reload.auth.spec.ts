/* eslint-disable max-lines -- The cold-reload journeys share offline draft and browser fixtures. */
import { randomBytes } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';

import type { Locator, Page } from '@playwright/test';

import { waitForAppShellPrefetch, waitForCachedAppShell } from '../support/app-worker';

import { openMoreOptions } from './support/more-options';
import {
  authClientHeaders,
  expect,
  logout,
  requestPairingWithPin,
  signInDestination,
  signup,
  test as authTest,
  waitForRequestWindow,
} from './support/fixtures';
import {
  beginMovement,
  completeVaultPull,
  createLedgerAccount,
  ledgerAccount,
  lockPersonalVault,
  openPersonal,
  openPersonalVaultDetails,
  personalTopic,
  publishLedgerAccount,
  setupPersonalVault,
  submitLedgerAccount,
  vaultSync,
} from './support/ledger';
import { enterResetPin, forgotPin, submitResetWords } from './support/pin-reset';
import { offlineBrowserCookie, offlineGatePath } from './support/network-gate';

const account = 'Synthetic cash for offline reload';
const category = 'Synthetic books after offline reload';
const note = 'Synthetic expense saved after an offline reload';
const pin = '048261';

const test = authTest.extend<{ setOffline: (offline: boolean) => Promise<void> }>({
  setOffline: async ({ baseURL, browserName, context, request }, use) => {
    // Firefox can leave worker-owned network requests online during context emulation.
    const marker = browserName === 'firefox' ? randomBytes(16).toString('hex') : undefined;
    const gate = marker ? offlineGatePath(process.env['E2E_TELEMETRY_DIR']!, marker) : undefined;
    let closed = false;
    const setGate = (offline: boolean) => {
      if (!gate || offline === closed) {
        return;
      }

      // Update the marker and its state together even if a test timeout starts fixture teardown.
      if (offline) {
        writeFileSync(gate, '');
      } else {
        unlinkSync(gate);
      }

      closed = offline;
    };

    if (marker) {
      await context.addCookies([
        { name: offlineBrowserCookie, value: marker, url: new URL('/', baseURL).href, httpOnly: true },
      ]);
    }

    try {
      await use(async (offline) => {
        setGate(offline);

        // Keep Firefox's service-worker navigation available while the gateway drops this context's traffic.
        if (!gate) {
          await context.setOffline(offline);
        }

        if (!gate || !offline) {
          return;
        }

        // The context's API client shares its cookies and bypasses browser offline emulation.
        await expect(context.request.get('/healthz')).rejects.toThrow(/socket hang up|ECONNRESET/);

        const online = await request.get('/healthz');

        expect(online.ok()).toBe(true);
      });
    } finally {
      setGate(false);
    }
  },
});

test.use({ serviceWorkers: 'allow' });

async function expectCachedShell(page: Page, locale: 'en' | 'es'): Promise<void> {
  const root = new URL(`/app/${locale}/`, page.url());
  const manifestResponse = await page.request.get(new URL('ngsw.json', root).href);

  expect(manifestResponse.ok()).toBe(true);
  const manifest = await manifestResponse.json();
  const assets = Object.keys(manifest.hashTable);

  expect(assets).toContain(`${root.pathname}index.csr.html`);

  await waitForAppShellPrefetch(page, locale);

  await expect
    .poll(
      () =>
        page.evaluate(async (files) => {
          const names = await caches.keys();
          const cached = new Set<string>();

          for (const name of names) {
            const cache = await caches.open(name);
            const requests = await cache.keys();

            for (const request of requests) {
              cached.add(new URL(request.url).pathname);
            }
          }

          return files.filter((file) => !cached.has(file));
        }, assets),
      // Angular defers full prefetch on subdomains, using the same idle scheduler as production.
      { timeout: 90_000 },
    )
    .toEqual([]);
}

async function inspectCache(page: Page, plaintext: string[]) {
  return page.evaluate(async (privateValues) => {
    const stored = [];
    const names = await caches.keys();

    for (const name of names) {
      const cache = await caches.open(name);
      const requests = await cache.keys();

      for (const request of requests) {
        const path = new URL(request.url).pathname;
        const response = await cache.match(request);
        const body = await response?.text();
        const html = response?.headers.get('content-type')?.includes('text/html');
        const containsSession = Boolean(html && body?.includes('auth-initial-session'));
        const leaked = containsSession || privateValues.some((value) => body?.includes(value));

        stored.push({ path, html, leaked });
      }
    }

    return stored;
  }, plaintext);
}

async function enterPin(page: Page): Promise<void> {
  const pinField = page.getByRole('region', { name: 'Welcome back' }).getByLabel('Your PIN', { exact: true });

  await pinField.fill(pin);

  // Personal renders these routes after the vault's ledger is available.
  await expect(page.locator('app-personal-index, app-personal-accounts, app-personal-movements')).toBeVisible({
    timeout: 20_000,
  });
}

async function saveOfflineWhileGoingBack(page: Page, save: Locator): Promise<void> {
  await page.evaluate(() => {
    const encrypt = SubtleCrypto.prototype.encrypt;

    SubtleCrypto.prototype.encrypt = function (this: SubtleCrypto, ...args: Parameters<typeof encrypt>) {
      SubtleCrypto.prototype.encrypt = encrypt;
      document.documentElement.dataset['offlineSaveHeld'] = 'true';

      return new Promise((resolve, reject) => {
        window.addEventListener(
          'test-complete-offline-save',
          () => {
            void encrypt.apply(this, args).then(resolve, reject);
          },
          { once: true },
        );
      });
    };
  });

  await save.click();

  await expect(page.locator('html')).toHaveAttribute('data-offline-save-held', 'true');

  const back = page.getByRole('link', { name: 'Back to Movements', exact: true });

  await back.hover();

  await page.mouse.down();

  // Let the backup status appear during the gesture, while the pointer is still down.
  await page.evaluate(() => window.dispatchEvent(new Event('test-complete-offline-save')));

  await expect(vaultSync(page)).toHaveText('Waiting for backup');

  await page.mouse.up();

  await expect(page).toHaveURL('/app/en/personal/movements');
}

test(
  'reloads, unlocks and backs up an offline ledger after session revalidation',
  {
    tag: ['@personal', '@sync', '@session'],
  },
  async ({ page, setOffline }) => {
    test.slow();

    const failures: string[] = [];

    page.on('pageerror', (error) => failures.push(error.name));
    page.on('console', (message) => {
      if (/NG05\d\d|violates (the following )?Content Security Policy/i.test(message.text())) {
        failures.push(message.type());
      }
    });

    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'credentials', { value: undefined });
      document.addEventListener('securitypolicyviolation', (event) =>
        document.documentElement.setAttribute(
          'data-csp-violation',
          [event.effectiveDirective, event.blockedURI, event.sourceFile.split('/').at(-1)].join(' '),
        ),
      );
    });

    await page.goto('/app/en/missing-page');

    await expectCachedShell(page, 'en');

    const email = await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const endpoints = ['/api/auth/session'];
    const requests = endpoints.map((path) =>
      page.waitForResponse((response) => new URL(response.url()).pathname === path),
    );

    await page.evaluate((paths) => Promise.all(paths.map((path) => fetch(path, { cache: 'no-store' }))), endpoints);

    const responses = await Promise.all(requests);

    for (const response of responses) {
      const headers = await response.request().allHeaders();

      expect(response.ok()).toBe(true);
      expect(response.fromServiceWorker()).toBe(false);
      expect(headers).not.toHaveProperty('ngsw-bypass');
    }

    const personal = new URL('/app/en/personal', page.url()).href;
    const movements = page.locator('app-personal-movements');
    const expense = movements
      .getByRole('list', { name: 'Movement list' })
      .locator('[data-movement-row]')
      .filter({ hasText: note });

    await setOffline(true);

    const shell = await page.reload();
    const shellHtml = await shell?.text();
    const shellNonce = shellHtml?.match(/ngcspnonce="([^"]+)"/i)?.[1];

    expect(shell?.ok()).toBe(true);
    expect(shellNonce).toBeTruthy();
    const shellPolicy = shell?.headers()['content-security-policy'];

    expect(shellPolicy).toContain(`style-src 'self' 'nonce-${shellNonce}'`);
    expect(shellPolicy).not.toContain("'unsafe-inline'");
    expect(shellHtml).toMatch(/<body[^>]*\bngcm/);
    expect(shellHtml).not.toContain('auth-initial-session');
    expect(shellHtml).not.toContain(email);

    // An Angular-proxied fetch would resolve with a synthetic 504 when the origin is unreachable.
    const failedNatively = await page.evaluate(async (paths) => {
      const results = await Promise.allSettled(paths.map((path) => fetch(path, { cache: 'no-store' })));

      return results.map((result) => result.status === 'rejected' && result.reason.name === 'TypeError');
    }, endpoints);

    expect(failedNatively).toEqual([true]);

    await expect(movements).toHaveCount(0);

    await enterPin(page);

    await expect(
      page.getByText('You’re offline. We’ll check your sign-in when you reconnect.', { exact: true }),
    ).toBeVisible();

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, account)).toBeVisible();

    await beginMovement(page, 'Expense');

    await movements.getByText('Change note, account or date', { exact: true }).click();

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

    await movements.getByRole('textbox', { name: 'Category', exact: true }).fill(category);

    await movements.getByLabel('Note', { exact: true }).fill(note);

    const amount = movements.getByLabel('Amount', { exact: true });

    await amount.click();

    await expect(amount).toBeFocused();

    await page.keyboard.insertText('24.63');

    await expect(amount).toHaveValue('24.63');

    await saveOfflineWhileGoingBack(page, movements.getByRole('button', { name: 'Save movement', exact: true }));

    await personalTopic(page, 'movements');

    await expect(expense).toContainText('24.63');

    await expect(vaultSync(page)).toHaveText('Waiting for backup');

    await page.reload();

    await enterPin(page);

    await personalTopic(page, 'movements');

    await expect(expense).toContainText('24.63');

    await expect(vaultSync(page)).toHaveText('Waiting for backup');

    await expect(movements.getByRole('heading', { name: 'Movements', exact: true })).toBeFocused();

    await expense.getByRole('link').click();

    const movementOptions = await openMoreOptions(movements);

    await movementOptions.getByRole('button', { name: 'Edit', exact: true }).click();

    await expect(movements.getByRole('heading', { name: 'Edit movement', exact: true, level: 1 })).toBeFocused();

    const updatedAmount = movements.getByRole('textbox', { name: 'Amount', exact: true });

    await updatedAmount.fill('25.31');

    await expect(updatedAmount).toHaveValue('25.31');

    await movements.getByRole('button', { name: 'Save changes', exact: true }).click();

    await expect(movements.getByRole('status')).toHaveText('Saved to your data.');

    await personalTopic(page, 'movements');

    await expect(expense).toContainText('25.31');

    await expect(page.locator('html')).not.toHaveAttribute('data-csp-violation');

    expect(failures).toEqual([]);
    const revalidation = page.waitForResponse(
      (response) => response.url().endsWith('/api/auth/session') && response.ok(),
    );
    const reconciled = page.waitForResponse((response) => response.url().endsWith('/sync/pull') && response.ok());
    const backup = page.waitForRequest((request) => request.url().endsWith('/sync/push'));
    const first = Promise.race([revalidation.then(() => 'session'), backup.then(() => 'backup')]);
    const writerFirst = Promise.race([reconciled.then(() => 'pull'), backup.then(() => 'backup')]);

    await setOffline(false);

    const firstRequest = await first;

    expect(firstRequest).toBe('session');

    await expect(writerFirst).resolves.toBe('pull');

    await backup;

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    const rendered = await page.reload();

    expect(rendered?.headers()['cache-control']).toBe('no-store, no-transform');
    const renderedHtml = await rendered?.text();
    const nonce = renderedHtml?.match(/ngcspnonce="([^"]+)"/i)?.[1];

    expect(nonce).toBeTruthy();
    expect(nonce).not.toBe(shellNonce);
    expect(rendered?.headers()['content-security-policy']).toContain(`'nonce-${nonce}'`);

    await enterPin(page);

    await personalTopic(page, 'movements');

    await expect(movements.getByRole('heading', { name: 'Movements', exact: true, level: 1 })).toBeVisible({
      timeout: 20_000,
    });

    await expect(expense).toContainText('25.31');

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await logout(page);

    await expect(page).toHaveURL(signInDestination('en'));

    await page.waitForLoadState('load');

    await waitForCachedAppShell(page, 'en');

    await setOffline(true);

    await page.goto('/app/en/home');

    await page.reload();

    await expect(page.getByText('No connection. Go online to sign in.', { exact: true })).toBeVisible();

    await page.goto(personal);

    await expect(page.getByText('No connection. Go online to sign in.', { exact: true })).toBeVisible();

    await expect(page.getByRole('region', { name: 'Vault', exact: true })).toHaveCount(0);

    await expect(movements).toHaveCount(0);

    const stored = await inspectCache(page, [email, account, category, note]);

    expect(stored.filter(({ path }) => /^\/(?:api|telemetry)(?:\/|$)/.test(path))).toEqual([]);
    expect(stored.filter(({ html }) => html).map(({ path }) => path)).toEqual(['/app/en/index.csr.html']);
    expect(stored.filter(({ leaked }) => leaked)).toEqual([]);
  },
);

test(
  'keeps a cold offline draft until the user resolves a conflicting remote edit',
  { tag: ['@personal', '@sync', '@session'] },
  async ({ page, browser, setOffline }, info) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await page.goto('/app/en/missing-page');

    await expectCachedShell(page, 'en');

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Your data is synced');

    await openPersonalVaultDetails(page);

    const workspace = page.url();
    const storageState = await page.context().storageState();
    const peerContext = await browser.newContext({
      storageState: {
        ...storageState,
        // Only the original Firefox context should be subject to the offline network gate.
        cookies: storageState.cookies.filter(({ name }) => name !== offlineBrowserCookie),
      },
      baseURL: info.project.use.baseURL,
      extraHTTPHeaders: authClientHeaders(),
    });

    try {
      const peer = await peerContext.newPage();

      await peer.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

      await waitForRequestWindow(34);

      await peer.goto(workspace);

      await peer.getByRole('link', { name: 'Link a device', exact: true }).click();

      await peer.getByLabel('Your PIN', { exact: true }).fill(pin);

      await peer.getByLabel('Repeat your PIN', { exact: true }).fill(pin);

      await requestPairingWithPin(peer);

      const code = peer.getByRole('status', { name: /^Pairing code, / });

      await expect(code).toHaveText(/^\d{4} \d{4}$/);

      await page.getByRole('link', { name: 'Link a device', exact: true }).click();

      await page.getByRole('link', { name: 'Review request', exact: true }).click();

      const pairingCode = await code.innerText();

      await page.getByLabel('Pairing code', { exact: true }).fill(pairingCode);

      await page.getByLabel('Your PIN', { exact: true }).fill(pin);

      await page.getByRole('button', { name: 'Approve this device', exact: true }).click();

      await expect(page.getByRole('status').filter({ hasText: 'Device approved.' })).toBeVisible();

      await peer.getByRole('link', { name: 'Unlock your vault', exact: true }).click({ timeout: 45_000 });

      await waitForRequestWindow(22);

      await completeVaultPull(peer, () => openPersonal(peer).click());

      await expect(vaultSync(peer)).toHaveText('Your data is synced');

      await page.bringToFront();

      await page.goto(workspace);

      await page.getByLabel('Your PIN', { exact: true }).fill(pin);

      await completeVaultPull(page, () => openPersonal(page).click());

      await expect(vaultSync(page)).toHaveText('Your data is synced');

      await waitForRequestWindow(26);

      await setOffline(true);

      await page.reload();

      await enterPin(page);

      await personalTopic(page, 'accounts');

      await expect(page.getByRole('heading', { name: 'Accounts', exact: true })).toBeFocused();

      await ledgerAccount(page, account).getByRole('link').click();

      const original = page.getByRole('region', { name: account, exact: true }).getByRole('listitem');

      const localName = 'Synthetic cold draft';
      const remoteName = 'Synthetic remote account';

      const accountOptions = await openMoreOptions(page);

      await accountOptions.getByRole('button', { name: `Rename ${account}`, exact: true }).click();

      await original.getByLabel('Account name', { exact: true }).fill(localName);

      await original.getByRole('button', { name: 'Save name', exact: true }).click();

      await expect(page.getByRole('heading', { name: localName, level: 1, exact: true })).toBeVisible();

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, localName)).toBeVisible();

      await expect(vaultSync(page)).toHaveText('Waiting for backup');

      await publishLedgerAccount(peer, remoteName);

      let pushes = 0;

      page.on('request', (request) => {
        if (request.url().endsWith('/sync/push')) {
          pushes++;
        }
      });

      const revalidated = page.waitForResponse(
        (response) => response.url().endsWith('/api/auth/session') && response.ok(),
      );
      const reconciled = page.waitForResponse((response) => response.url().endsWith('/sync/pull') && response.ok());

      await setOffline(false);

      // Returning to the original tab wakes its visibility-gated offline session check.
      await page.bringToFront();

      await Promise.all([revalidated, reconciled]);

      const conflict = page.getByRole('alert').filter({
        hasText: 'Your change couldn’t sync. Load the synced version before editing again.',
      });

      await expect(conflict).toBeVisible();

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, localName)).toBeVisible();

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, remoteName)).toHaveCount(0);

      expect(pushes).toBe(0);

      await page.getByRole('button', { name: 'Discard change and load synced version', exact: true }).click();

      await expect(conflict).toHaveCount(0);

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, localName)).toHaveCount(0);

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, remoteName)).toBeVisible();
    } finally {
      await peerContext.close();
    }
  },
);

test(
  'uses the Spanish shell for an offline visitor without an eligible session',
  { tag: ['@i18n'] },
  async ({ page, setOffline }) => {
    test.slow();

    await page.goto('/app/es/missing-page');

    await expectCachedShell(page, 'es');

    await setOffline(true);

    await page.goto('/app/es/personal');

    await expect(page.locator('html')).toHaveAttribute('lang', 'es');

    await expect(page.getByText('No hay conexión. Conéctate para entrar.', { exact: true })).toBeVisible();

    await expect(page).toHaveURL('/app/es/vault/offline');

    const header = page.getByRole('banner');
    const logo = header.getByRole('img', { name: 'Nive' });

    await expect(logo).toBeVisible();

    await expect(logo).toHaveJSProperty('complete', true);

    const logoWidth = await logo.evaluate((image: HTMLImageElement) => image.naturalWidth);

    expect(logoWidth).toBeGreaterThan(0);

    await expect(header.getByRole('navigation', { name: 'Idioma' })).toBeVisible();

    await expect(header.getByRole('button', { name: 'Tema oscuro' })).toBeEnabled();

    await expect(page.getByRole('main').getByRole('link', { name: 'Privacidad', exact: true })).toBeVisible();

    await expect(page.getByRole('region', { name: 'Bóveda', exact: true })).toHaveCount(0);
  },
);

test.describe('PIN reset with a failed upload', () => {
  // Direct requests let Playwright intercept the write before it reaches the server.
  test.use({ serviceWorkers: 'block' });

  test(
    'a PIN change preserves an encrypted Personal write already waiting to sync',
    { tag: ['@personal', '@sync', '@recovery'] },
    async ({ page }) => {
      test.slow();

      const email = await signup(page);

      await page.goto('/app/en/personal');

      const words = await setupPersonalVault(page, 'pin', pin);

      await page.route('**/sync/push', (route) => route.abort());

      const pending = page.waitForRequest('**/sync/push');
      const pendingName = 'Synthetic account pending a PIN change';

      await submitLedgerAccount(page, pendingName);

      await pending;

      await expect(vaultSync(page)).toHaveText('We couldn’t sync your data');

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, pendingName)).toBeVisible();

      await ledgerAccount(page, pendingName).getByRole('link').click();

      const detail = page.url();

      await lockPersonalVault(page);

      await forgotPin(page).click();

      await page.unroute('**/sync/push');

      await page.context().setExtraHTTPHeaders(authClientHeaders());

      await submitResetWords(page, words, email);

      await enterResetPin(page, '372658');

      await expect(page).toHaveURL(detail, { timeout: 20_000 });

      await personalTopic(page, 'accounts');

      await expect(ledgerAccount(page, pendingName)).toBeVisible({ timeout: 20_000 });

      await expect(vaultSync(page)).toHaveText('Your data is synced', { timeout: 20_000 });
    },
  );
});

test(
  'a device-only draft is kept on cancel and discarded after consent',
  { tag: ['@personal', '@sync', '@recovery'] },
  async ({ page, setOffline }) => {
    test.slow();

    await page.goto('/app/en/missing-page');

    await expectCachedShell(page, 'en');

    const email = await signup(page);

    await page.goto('/app/en/personal');

    const words = await setupPersonalVault(page, 'pin', pin);
    const initialName = 'Synthetic account before offline';
    const pendingName = 'Synthetic device-only draft';
    const warning = page.getByRole('heading', { name: 'You have an unsynced change' });

    await publishLedgerAccount(page, initialName);

    await setOffline(true);

    await page.reload();

    await enterPin(page);

    await personalTopic(page, 'accounts');

    await ledgerAccount(page, initialName).getByRole('link').click();

    const original = page.locator('app-personal-accounts');

    const accountOptions = await openMoreOptions(original);

    await accountOptions.getByRole('button', { name: `Rename ${initialName}`, exact: true }).click();

    const name = original.getByRole('textbox', { name: 'Account name', exact: true });

    await expect(name).toBeFocused();

    await name.fill(pendingName);

    await expect(name).toHaveValue(pendingName);

    await original.getByRole('button', { name: 'Save name', exact: true }).click();

    await expect(original.getByRole('heading', { name: pendingName, exact: true })).toBeVisible();

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, pendingName)).toBeVisible({ timeout: 20_000 });

    const accountsUrl = page.url();

    await page.reload();

    await setOffline(false);

    await forgotPin(page).click();

    await submitResetWords(page, words, email);

    await expect(warning).toBeVisible({ timeout: 20_000 });

    const reset = new URL(page.url());

    reset.searchParams.delete('reset');
    reset.hash = 'forgot-pin';

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    const pinField = page.getByRole('region', { name: 'Welcome back' }).getByLabel('Your PIN', { exact: true });

    await expect(pinField).toBeVisible({ timeout: 20_000 });

    await expect(page).toHaveURL(accountsUrl);

    await setOffline(true);

    await enterPin(page);

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, pendingName)).toBeVisible({ timeout: 20_000 });

    await page.reload();

    await setOffline(false);

    await forgotPin(page).click();

    await expect(page).toHaveURL(reset.href);

    await submitResetWords(page, words, email);

    await expect(warning).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: 'Continue', exact: true }).click();

    await enterResetPin(page, '372658');

    await expect(page).toHaveURL(accountsUrl, { timeout: 20_000 });

    await expect(vaultSync(page)).toHaveText('Your data is synced', { timeout: 20_000 });

    await personalTopic(page, 'accounts');

    await expect(ledgerAccount(page, pendingName)).toHaveCount(0);

    await expect(ledgerAccount(page, initialName)).toBeVisible();
  },
);
