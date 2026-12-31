import type { BrowserContext, Page } from '@playwright/test';

import { waitForAppShellPrefetch } from '../support/app-worker';

import { expect, test } from './support/fixtures';

const area = { tag: ['@shell', '@gateway'] };
const generation = 'nive:local-data-generation';
const owner = '11111111-1111-4111-8111-111111111111';
const legacyVault = `visomi-vault:${owner}`;
const legacyReplica = `visomi-sync:${owner}`;
const currentVault = `visomi-vault:g1:${owner}`;
const otherDatabase = 'visomi-vault:auxiliary';
const legacyLocalKeys = [
  'nive:offline-eligibility',
  'nive:passkey-used',
  'nive:vault-rp-id',
  `visomi.vault-pairing.v1:${owner}:tenant:scope`,
  `nive:welcome:${owner}`,
  `nive:replace-passkey:${owner}`,
  `nive:personal-workspace:${owner}`,
  `nive:revoked-personal-device:${owner}`,
  'nive:recovery-deferral:/api/vault/scope',
  'nive:combined-prf:v1:synthetic',
];
const legacyTabKeys = [
  'nive:combined-registration:v1',
  'nive:combined-email:v1',
  'nive:passkey-recovery-email',
  'nive:household-invite',
  'nive:personal-return',
  `nive:combined-signup-pin:${owner}`,
  `nive:quick-expense:${owner}`,
  'nive:pin-reset-return:tenant:scope:object',
  `vault-recovery-enrollment:${owner}:/api/vault/scope`,
];
const currentDraft = `nive:g1:nive:welcome:${owner}`;
const currentTabDraft = `nive:g1:nive:quick-expense:${owner}`;
const retained = ['nive.theme', 'nive:handoff-verifier', 'nive:passkey-used-by-another-feature'];

function sitePath(path: string): string {
  return new URL(path, test.info().project.use.baseURL).href;
}

function formerHostFixture(name: string): string {
  const url = new URL(sitePath('/cutover-fixture'));

  url.hostname = `${name}.nive.localhost`;

  return url.href;
}

const entry = (locale = 'en') => sitePath(`/app/${locale}/passkey/sign-in`);

async function blank(context: BrowserContext, page: Page, url: string): Promise<void> {
  await context.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<html lang="en"></html>' }));

  await page.goto(url);

  await context.unroute(url);
}

async function database(page: Page, dbName: string, keepOpen = false): Promise<unknown> {
  return page.evaluate(
    ({ name, hold }) =>
      new Promise<unknown>((resolve, reject) => {
        const request = indexedDB.open(name, 1);

        request.onupgradeneeded = () => request.result.createObjectStore('synthetic').put('synthetic', 'row');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const row = db.transaction('synthetic').objectStore('synthetic').get('row');

          row.onsuccess = () => resolve(row.result);
          row.onerror = () => reject(row.error);

          if (hold) {
            db.onversionchange = () => {
              document.documentElement.dataset['versionChange'] = 'requested';
            };
            window.addEventListener('close-synthetic-db', () => db.close(), { once: true });
          } else {
            db.close();
          }
        };
      }),
    { name: dbName, hold: keepOpen },
  );
}

async function dbNames(page: Page): Promise<(string | undefined)[]> {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();

    return databases.map(({ name }) => name).sort();
  });
}

async function seededKeys(page: Page): Promise<void> {
  await page.evaluate(
    ({ local, tab, account }) => {
      local.forEach((key) => localStorage.setItem(key, key === 'nive.theme' ? 'dark' : 'synthetic'));
      localStorage.setItem('nive:passkey-used', 'true');
      localStorage.setItem('nive:offline-eligibility', JSON.stringify({ ownerId: account, confirmedAt: Date.now() }));
      tab.forEach((key) => sessionStorage.setItem(key, 'synthetic'));
    },
    {
      local: [...legacyLocalKeys, ...retained, currentDraft],
      tab: [...legacyTabKeys, currentTabDraft],
      account: owner,
    },
  );
}

async function expectStoredDatabases(page: Page, databases: string[]): Promise<void> {
  const marker = await page.evaluate((key) => localStorage.getItem(key), generation);
  const names = await dbNames(page);

  expect(marker).toBeNull();
  expect(names).toEqual([...databases].sort());
}

async function expectSharedStorage(page: Page): Promise<void> {
  await expectStoredDatabases(page, [legacyReplica, otherDatabase, currentVault, legacyVault]);

  const stored = await page.evaluate(
    ({ local, tab }) => ({
      local: local.map((key) => localStorage.getItem(key)),
      tab: tab.map((key) => sessionStorage.getItem(key)),
      retained: [localStorage.getItem('nive.theme'), localStorage.getItem('nive:passkey-used')],
    }),
    { local: [...legacyLocalKeys, ...retained, currentDraft], tab: [...legacyTabKeys, currentTabDraft] },
  );

  expect(stored.local.every((value) => value !== null)).toBe(true);
  expect(stored.tab).toEqual([...legacyTabKeys, currentTabDraft].map(() => 'synthetic'));
  expect(stored.retained).toEqual(['dark', 'true']);
}

async function expectEntry(page: Page, title = 'Sign in to Nive'): Promise<void> {
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();

  await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

  await expect(page.locator('app-passkey-entry').getByRole('button')).toBeEnabled();
}

test(
  'preserves all stored data across shared app launches and keeps former host storage separate',
  area,
  async ({ context, page }) => {
    for (const name of ['app', 'auth', 'vault']) {
      await blank(context, page, formerHostFixture(name));

      await database(page, legacyVault);

      await seededKeys(page);
    }

    await blank(context, page, sitePath('/cutover-fixture'));

    for (const name of [legacyVault, legacyReplica, currentVault, otherDatabase]) {
      await database(page, name);
    }

    await seededKeys(page);

    await page.goto(entry('es'));

    await expectEntry(page, 'Entra a Nive');

    await expectSharedStorage(page);

    await page.reload();

    await expectEntry(page, 'Entra a Nive');

    await expectSharedStorage(page);

    for (const name of ['app', 'auth', 'vault']) {
      const tab = await context.newPage();

      await blank(context, tab, formerHostFixture(name));

      await expectStoredDatabases(tab, [legacyVault]);

      const hint = await tab.evaluate(() => localStorage.getItem('nive:passkey-used'));

      expect(hint).toBe('true');

      await tab.close();
    }
  },
);

test(
  'opens both tabs and uses current storage while a former database remains open',
  area,
  async ({ context, page: old }) => {
    await blank(context, old, sitePath('/cutover-fixture'));

    await database(old, legacyVault);

    await database(old, legacyReplica, true);

    const first = await context.newPage();
    const second = await context.newPage();

    for (const tab of [first, second]) {
      await tab.goto(entry());

      await expectEntry(tab);

      const current = await database(tab, currentVault);

      expect(current).toBe('synthetic');

      await expectStoredDatabases(tab, [legacyReplica, currentVault, legacyVault]);
    }

    await expect(old.locator('html')).not.toHaveAttribute('data-version-change');

    await old.evaluate(() => window.dispatchEvent(new Event('close-synthetic-db')));

    await expectStoredDatabases(old, [legacyReplica, currentVault, legacyVault]);
  },
);

test(
  'opens a clean browser offline and preserves data across subsequent offline opens',
  area,
  async ({ context, page }) => {
    await page.goto(entry());

    await expectEntry(page);

    await expectStoredDatabases(page, []);

    await waitForAppShellPrefetch(page, 'en');

    // The first visit loaded its lazy route before the worker controlled the page.
    await page.reload();

    await expectEntry(page);

    await database(page, legacyVault);

    await seededKeys(page);

    await context.setOffline(true);

    await page.reload();

    await expectEntry(page);

    await expectStoredDatabases(page, [legacyVault]);

    const eligibility = await page.evaluate(() => localStorage.getItem('nive:offline-eligibility'));

    expect(eligibility).toContain(owner);
  },
);

async function waitForCachedShell(page: Page): Promise<void> {
  const response = await page.request.get(sitePath('/app/en/ngsw.json'));

  await expect(response).toBeOK();

  const manifest: { assetGroups: { name: string; urls: string[] }[] } = await response.json();
  const assets = manifest.assetGroups.find(({ name }) => name === 'app-shell')?.urls ?? [];

  expect(assets.length).toBeGreaterThan(0);

  // Firefox waits for the current worker's events to finish before activating its replacement.
  // Inspect Cache Storage without issuing fetch events that extend the worker's startup work.
  await expect
    .poll(
      () =>
        page.evaluate(async (paths) => {
          const cacheNames = await caches.keys();
          const shellCache = cacheNames.find((name) => name.endsWith(':assets:app-shell:cache'));

          if (!shellCache) {
            return false;
          }

          const cache = await caches.open(shellCache);
          const requests = await cache.keys();
          const cached = new Set(requests.map(({ url }) => new URL(url).pathname));

          return paths.every((path) => cached.has(path));
        }, assets),
      { message: 'The current worker has prefetched the app shell', timeout: test.info().timeout },
    )
    .toBe(true);
}

async function installWorker(page: Page, path: string): Promise<void> {
  const url = sitePath(path);

  await page.evaluate(async (script) => {
    await navigator.serviceWorker.register(script, { updateViaCache: 'none' });
  }, url);

  await page.waitForFunction(
    async (script) => {
      const workers = navigator.serviceWorker;
      // Firefox can report an outdated state on the document's controller object.
      const registration = await workers.getRegistration();
      const active = registration?.active;

      return active?.scriptURL === script && active.state === 'activated' && workers.controller?.scriptURL === script;
    },
    url,
    { polling: 200, timeout: 25_000 },
  );
}

async function replaceWorkerWithOpenDraft(page: Page) {
  await waitForCachedShell(page);

  await page.evaluate(() => Reflect.set(window, 'cutoverDraft', 'synthetic'));

  await installWorker(page, '/app/en/app-shell-worker.js?replacement');

  return page.evaluate(async () => {
    const shell = await fetch('/app/en/index.csr.html');

    return { shellAvailable: shell.ok, draft: Reflect.get(window, 'cutoverDraft') as unknown };
  });
}

test('replacement of a retired worker reloads the open Vault document once', area, async ({ context, page }) => {
  test.setTimeout(60_000);

  await blank(context, page, entry());

  await database(page, legacyVault);

  await seededKeys(page);

  await installWorker(page, '/app/en/ngsw-worker.js');

  await waitForCachedShell(page);

  let documentLoads = 0;

  page.on('domcontentloaded', () => documentLoads++);

  await installWorker(page, '/app/en/app-shell-worker.js');

  await expectEntry(page);

  await expectStoredDatabases(page, [legacyVault]);

  await waitForAppShellPrefetch(page, 'en');

  const documentAfterActivation = await replaceWorkerWithOpenDraft(page);

  expect(documentAfterActivation).toEqual({ shellAvailable: true, draft: 'synthetic' });
  expect(documentLoads).toBe(1);
});

test('a fresh worker installation preserves the document on replacement', area, async ({ page }) => {
  test.setTimeout(45_000);

  await page.goto(entry());

  await expectEntry(page);

  await waitForAppShellPrefetch(page, 'en');

  const documentAfterActivation = await replaceWorkerWithOpenDraft(page);

  expect(documentAfterActivation).toEqual({ shellAvailable: true, draft: 'synthetic' });
});
