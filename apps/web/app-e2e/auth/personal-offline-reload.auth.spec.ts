import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { devices, type Page } from '@playwright/test';

import { ensureAppWorkerControlsPage } from '../support/app-worker';

import { expect, logout, signup, test as authTest } from './support/fixtures';
import { createLedgerAccount, ledgerAccount, setupPersonalVault, vaultSync } from './support/ledger';
import { offlineReloadUserAgentSuffix } from './support/network-gate';

const account = 'Synthetic cash for offline reload';
const category = 'Synthetic books after offline reload';
const note = 'Synthetic expense saved after an offline reload';
const pin = '048261';
const offlineFirefoxUserAgent = `${devices['Desktop Firefox'].userAgent}${offlineReloadUserAgentSuffix}`;

const test = authTest.extend<{ setOffline: (offline: boolean) => Promise<void> }>({
  launchOptions: async ({ browserName, launchOptions }, use) => {
    // Firefox worker requests use the browser preference instead of the context override.
    await use(
      browserName === 'firefox'
        ? {
            ...launchOptions,
            firefoxUserPrefs: {
              ...launchOptions.firefoxUserPrefs,
              'general.useragent.override': offlineFirefoxUserAgent,
            },
          }
        : launchOptions,
    );
  },
  userAgent: async ({ browserName, userAgent }, use) => {
    await use(browserName === 'firefox' ? offlineFirefoxUserAgent : userAgent);
  },
  setOffline: async ({ browserName, context }, use) => {
    // Firefox can leave worker-owned network requests online during context emulation.
    const gate = browserName === 'firefox' ? join(process.env['E2E_TELEMETRY_DIR']!, 'network-offline') : undefined;
    let closed = false;

    try {
      await use(async (offline) => {
        if (gate && offline !== closed) {
          await (offline ? writeFile(gate, '') : unlink(gate));

          closed = offline;
        }

        await context.setOffline(offline);
      });
    } finally {
      if (gate && closed) {
        await unlink(gate);
      }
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

  await ensureAppWorkerControlsPage(page, locale);

  // The worker claims clients before Angular completes its asset prefetch.
  await expect
    .poll(() =>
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
  const vault = page.getByRole('region', { name: 'Vault', exact: true });

  await vault.getByLabel('Local unlock PIN', { exact: true }).fill(pin);

  await vault.getByRole('button', { name: 'Unlock with PIN', exact: true }).click();
}

test(
  'reloads, unlocks and backs up an offline ledger after session revalidation',
  {
    tag: ['@personal', '@sync', '@session'],
  },
  async ({ page, setOffline }) => {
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
        document.documentElement.setAttribute('data-csp-violation', `${event.effectiveDirective} ${event.blockedURI}`),
      );
    });

    const email = await signup(page);

    await expectCachedShell(page, 'en');

    await page.getByRole('main').getByRole('link', { name: 'Personal finances', exact: true }).click();

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, account);

    await expect(vaultSync(page)).toHaveText('Vault synced');

    const endpoints = ['/api/auth/session', '/telemetry/config'];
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
    const movements = page.getByRole('region', { name: 'Movements' });
    const expense = movements
      .getByRole('list', { name: 'Movement list' })
      .getByRole('listitem')
      .filter({ hasText: note });

    await setOffline(true);

    const shell = await page.reload();
    const shellHtml = await shell?.text();

    expect(shell?.ok()).toBe(true);
    expect(shellHtml).toMatch(/<body[^>]*\bngcm/);
    expect(shellHtml).not.toContain('auth-initial-session');
    expect(shellHtml).not.toContain(email);

    await expect(
      page.getByText('You’re offline. We’ll check your sign-in when you reconnect.', { exact: true }),
    ).toBeVisible();

    // An Angular-proxied fetch would resolve with a synthetic 504 when the origin is unreachable.
    const failedNatively = await page.evaluate(async (paths) => {
      const results = await Promise.allSettled(paths.map((path) => fetch(path, { cache: 'no-store' })));

      return results.map((result) => result.status === 'rejected' && result.reason.name === 'TypeError');
    }, endpoints);

    expect(failedNatively).toEqual([true, true]);

    await expect(movements).toHaveCount(0);

    await enterPin(page);

    await expect(ledgerAccount(page, account)).toBeVisible();

    await movements.getByLabel('Movement type', { exact: true }).first().selectOption('expense');

    await movements.getByLabel('Source account', { exact: true }).selectOption({ label: `${account} (MXN)` });

    await movements.getByRole('textbox', { name: 'Category', exact: true }).fill(category);

    await movements.getByLabel('Note', { exact: true }).fill(note);

    const amount = movements.getByLabel('Amount', { exact: true });

    await amount.click();

    await expect(amount).toBeFocused();

    await page.keyboard.insertText('24.63');

    await expect(amount).toHaveValue('24.63');

    await movements.getByRole('button', { name: 'Save movement', exact: true }).click();

    await expect(expense).toContainText('24.63');

    await expect(vaultSync(page)).toHaveText('Waiting for backup');

    await expect(page.locator('html')).not.toHaveAttribute('data-csp-violation');

    expect(failures).toEqual([]);
    const revalidation = page.waitForResponse(
      (response) => response.url().endsWith('/api/auth/session') && response.ok(),
    );
    const backup = page.waitForRequest((request) => request.url().endsWith('/sync/push'));
    const first = Promise.race([revalidation.then(() => 'session'), backup.then(() => 'backup')]);

    await setOffline(false);

    const firstRequest = await first;

    expect(firstRequest).toBe('session');

    await backup;

    await expect(vaultSync(page)).toHaveText('Vault synced');

    const rendered = await page.reload();

    expect(rendered?.headers()['cache-control']).toBe('no-store');
    const renderedHtml = await rendered?.text();
    const nonce = renderedHtml?.match(/ngcspnonce="([^"]+)"/i)?.[1];

    expect(nonce).toBeTruthy();
    expect(rendered?.headers()['content-security-policy']).toContain(`'nonce-${nonce}'`);

    await enterPin(page);

    await expect(expense).toContainText('24.63');

    await expect(vaultSync(page)).toHaveText('Vault synced');

    await logout(page);

    await setOffline(true);

    try {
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
    } finally {
      await setOffline(false);
    }
  },
);

test(
  'uses the Spanish shell for an offline visitor without an eligible session',
  { tag: ['@i18n'] },
  async ({ page, setOffline }) => {
    await page.goto('/app/es/auth/sign-in');

    await expectCachedShell(page, 'es');

    await setOffline(true);

    try {
      await page.goto('/app/es/personal');

      await expect(page.locator('html')).toHaveAttribute('lang', 'es');

      await expect(page.getByText('No hay conexión. Conéctate para iniciar sesión.', { exact: true })).toBeVisible();

      await expect(page.getByRole('region', { name: 'Bóveda', exact: true })).toHaveCount(0);
    } finally {
      await setOffline(false);
    }
  },
);
