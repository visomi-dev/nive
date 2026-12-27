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

function surface(name: 'vault' | 'site' | 'app' | 'auth', path: string): string {
  return `${String(test.info().project.metadata[`${name}Origin`])}${path}`;
}

const entry = (locale = 'en') => surface('vault', `/${locale}/passkey/sign-in`);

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

async function marker(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), generation);
}

async function expectEntry(page: Page, title = 'Sign in to Nive'): Promise<void> {
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();

  await expect(page.locator('app-root')).not.toHaveAttribute('ngh');

  await expect(page.locator('app-passkey-entry').getByRole('button')).toBeEnabled();
}

async function expectCleanupComplete(page: Page): Promise<void> {
  await expect.poll(() => marker(page)).toBe('1');
}

test('retires only the Vault names and preserves current data on repeat opens', area, async ({ context, page }) => {
  for (const name of ['site', 'app', 'auth'] as const) {
    await blank(context, page, surface(name, '/cutover-fixture'));

    await database(page, legacyVault);

    await seededKeys(page);
  }

  await blank(context, page, surface('vault', '/cutover-fixture'));

  for (const name of [legacyVault, legacyReplica, currentVault, otherDatabase]) {
    await database(page, name);
  }

  await seededKeys(page);

  await page.goto(entry('es'));

  await expectEntry(page, 'Entra a Nive');

  await expectCleanupComplete(page);

  const namesAfterReset = await dbNames(page);

  expect(namesAfterReset).toEqual([otherDatabase, currentVault]);
  const stored = await page.evaluate(
    ({ local, tab }) => ({
      local: local.map((key) => localStorage.getItem(key)),
      tab: tab.map((key) => sessionStorage.getItem(key)),
    }),
    { local: legacyLocalKeys, tab: legacyTabKeys },
  );

  expect(stored).toEqual({ local: legacyLocalKeys.map(() => null), tab: legacyTabKeys.map(() => null) });

  await page.reload();

  await expectEntry(page, 'Entra a Nive');

  // Selective marker loss also leaves current data outside the deletion allowlist.
  await page.evaluate((key) => localStorage.removeItem(key), generation);

  await page.reload();

  await expectEntry(page, 'Entra a Nive');

  await expectCleanupComplete(page);

  const namesAfterRepeat = await dbNames(page);

  expect(namesAfterRepeat).toEqual([otherDatabase, currentVault]);
  const preserved = await page.evaluate(
    ({ keys, tab }) => [...keys.map((key) => localStorage.getItem(key)), sessionStorage.getItem(tab)],
    { keys: [...retained, currentDraft], tab: currentTabDraft },
  );

  expect(preserved).toEqual(['dark', 'synthetic', 'synthetic', 'synthetic', 'synthetic']);

  for (const [name, path] of [
    ['site', '/en/'],
    ['app', '/en/cutover-fixture'],
    ['auth', '/en/auth/sign-in/password'],
  ] as const) {
    const tab = await context.newPage();

    await tab.goto(surface(name, path));

    const otherMarker = await marker(tab);

    expect(otherMarker).toBeNull();
    const otherNames = await dbNames(tab);

    expect(otherNames).toEqual([legacyVault]);
    const hint = await tab.evaluate(() => localStorage.getItem('nive:passkey-used'));

    expect(hint).toBe('true');

    await tab.close();
  }
});

test(
  'opens both tabs and uses current storage while a retired database blocks cleanup',
  area,
  async ({ context, page: old }) => {
    await blank(context, old, surface('vault', '/cutover-fixture'));

    await database(old, legacyVault);

    await database(old, legacyReplica, true);

    await seededKeys(old);

    const first = await context.newPage();

    await first.addInitScript(() => sessionStorage.setItem('nive:combined-email:v1', 'synthetic'));

    await first.goto(entry());

    await expect(old.locator('html')).toHaveAttribute('data-version-change', 'requested');

    await expectEntry(first);

    const firstMarker = await marker(first);

    expect(firstMarker).toBeNull();

    const second = await context.newPage();

    await second.addInitScript(() => sessionStorage.setItem('nive:combined-email:v1', 'synthetic'));

    await second.goto(entry());

    await expectEntry(second);

    await expect.poll(() => dbNames(old)).toEqual([legacyReplica]);

    const secondMarker = await marker(second);

    expect(secondMarker).toBeNull();

    const legacyValues = await second.evaluate(() => [
      localStorage.getItem('nive:offline-eligibility'),
      sessionStorage.getItem('nive:combined-email:v1'),
    ]);

    expect(legacyValues).toEqual([null, null]);
    const currentValue = await database(second, currentVault);

    expect(currentValue).toBe('synthetic');
    const markerAfterWrite = await marker(second);

    expect(markerAfterWrite).toBeNull();

    await first.close();

    await old.evaluate(() => window.dispatchEvent(new Event('close-synthetic-db')));

    await expectCleanupComplete(second);

    const remainingNames = await dbNames(second);

    expect(remainingNames).toEqual([currentVault]);
    const retainedValue = await database(second, currentVault);

    expect(retainedValue).toBe('synthetic');
  },
);

test('runs from the prefetched offline shell and records a clean browser silently', area, async ({ context, page }) => {
  await page.goto(entry());

  await expectEntry(page);

  await expectCleanupComplete(page);

  const cleanNames = await dbNames(page);

  expect(cleanNames).toEqual([]);

  await waitForAppShellPrefetch(page, 'en');

  // The first visit loaded its lazy route before the worker controlled the page.
  await page.reload();

  await expectEntry(page);

  await database(page, legacyVault);

  await seededKeys(page);

  await page.evaluate((key) => localStorage.removeItem(key), generation);

  await context.setOffline(true);

  await page.reload();

  await expectEntry(page);

  await expectCleanupComplete(page);

  const remainingNames = await dbNames(page);

  expect(remainingNames).toEqual([]);
  const legacyEligibility = await page.evaluate(() => localStorage.getItem('nive:offline-eligibility'));

  expect(legacyEligibility).toBeNull();
});

async function installWorker(page: Page, path: string): Promise<void> {
  const url = surface('vault', path);

  await page.evaluate(async (script) => {
    await navigator.serviceWorker.register(script, { updateViaCache: 'none' });
  }, url);

  await page.waitForFunction(
    (script) => {
      const controller = navigator.serviceWorker.controller;

      return controller?.scriptURL === script && controller.state === 'activated';
    },
    url,
    { timeout: 25_000 },
  );
}

async function replaceWorkerWithOpenDraft(page: Page) {
  await page.evaluate(() => Reflect.set(window, 'cutoverDraft', 'synthetic'));

  await installWorker(page, '/en/app-shell-worker.js?replacement');

  return page.evaluate(async () => {
    const shell = await fetch('/en/index.csr.html');

    return { shellAvailable: shell.ok, draft: Reflect.get(window, 'cutoverDraft') as unknown };
  });
}

test('replacement of a retired worker reloads the open Vault document once', area, async ({ context, page }) => {
  test.setTimeout(60_000);

  await blank(context, page, entry());

  await database(page, legacyVault);

  await seededKeys(page);

  await installWorker(page, '/en/ngsw-worker.js');

  await installWorker(page, '/en/app-shell-worker.js');

  await expectEntry(page);

  await expectCleanupComplete(page);

  const remainingNames = await dbNames(page);

  expect(remainingNames).toEqual([]);

  await waitForAppShellPrefetch(page, 'en');

  const documentAfterActivation = await replaceWorkerWithOpenDraft(page);

  expect(documentAfterActivation).toEqual({ shellAvailable: true, draft: 'synthetic' });
});

test('a fresh worker installation preserves the document on replacement', area, async ({ page }) => {
  test.setTimeout(45_000);

  await page.goto(entry());

  await expectEntry(page);

  await waitForAppShellPrefetch(page, 'en');

  const documentAfterActivation = await replaceWorkerWithOpenDraft(page);

  expect(documentAfterActivation).toEqual({ shellAvailable: true, draft: 'synthetic' });
});
