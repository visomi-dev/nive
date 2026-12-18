import type { Page } from '@playwright/test';
import { wrappedKeySchema } from '@visomi-stack/shared-db';
import { PinUnlock, WebCryptoCipher } from '@visomi-stack/web-frontend-db';

import { expect, saveRecoveryKey, signup, test } from './support/fixtures';
import { expectLedgerAccount, publishLedgerAccount } from './support/ledger';

const note = 'Synthetic ledger account from the public origin';

const syntheticPin = () => Promise.resolve(new TextEncoder().encode('048261'));

async function custodyRows(
  page: Page,
  databaseName: string,
  records?: { keys: unknown[]; units: unknown[] },
): Promise<{ keys: unknown[]; units: unknown[] }> {
  return page.evaluate(
    ({ name, replacement }) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open(name, 1);

        open.onupgradeneeded = () => {
          for (const store of ['keys', 'units']) {
            open.result.createObjectStore(store, { keyPath: 'id' });
          }
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(['keys', 'units'], replacement ? 'readwrite' : 'readonly');
          const keys = tx.objectStore('keys');
          const units = tx.objectStore('units');
          const first = keys.getAll();
          const second = units.getAll();

          if (replacement) {
            keys.clear();
            units.clear();

            for (const value of replacement.keys) {
              keys.add(value);
            }
            for (const value of replacement.units) {
              units.add(value);
            }
          }

          tx.oncomplete = () => {
            db.close();
            resolve({ keys: first.result, units: second.result });
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        };
      }),
    { name: databaseName, replacement: records },
  );
}

async function expectCustodyFallback(page: Page, source: Page, name: string, legacy: unknown[]): Promise<void> {
  await expect(page.getByText(/Link this browser from a device that can open your vault/)).toBeVisible();

  await expect(page.getByRole('link', { name: 'Link a device', exact: true })).toBeVisible();

  const retained = await custodyRows(source, name);

  expect(retained.keys).toEqual(legacy);
}

test(
  'moves legacy custody after unlock or preserves it when frame storage is unavailable',
  {
    tag: '@vault-unlock',
  },
  async ({ page, context, baseURL, browserName }) => {
    const originErrors: string[] = [];

    page.on('console', (message) => {
      const text = message.text();

      if (/unable to post message|target origin .* does not match/i.test(text)) {
        originErrors.push(text);
      }
    });

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/app/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await page.getByRole('button', { name: 'Use a PIN on this device', exact: true }).click();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill('048261');

    await page.getByLabel('Confirm your new PIN', { exact: true }).fill('048261');

    await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();

    await saveRecoveryKey(page);

    await publishLedgerAccount(page, note);

    const personal = page.url();
    const current = new URL(baseURL!);
    const previous = new URL(current);

    previous.hostname = 'nive.localhost';
    const state = await context.request.get('/api/auth/session');
    const { user } = await state.json();
    const name = `visomi-vault:${user.id}`;

    await page.goto('/api/');

    const saved = await custodyRows(page, name, { keys: [], units: [] });
    const from = new PinUnlock(syntheticPin);
    const to = new PinUnlock(syntheticPin);
    const cipher = new WebCryptoCipher(crypto);
    const legacy: unknown[] = [];

    try {
      for (const value of saved.keys) {
        const row = value as { id: string; envelope: unknown; used: number };
        const envelope = wrappedKeySchema.parse(row.envelope);
        const binding = { ...envelope.context, origin: previous.origin };
        const oldSecret = await from.secret(envelope.context);
        const newSecret = await to.secret(binding);
        const key = await cipher.unwrap(oldSecret, envelope.context, envelope);

        try {
          const wrapped = await cipher.wrap(newSecret, key, binding);

          legacy.push({ ...row, envelope: wrapped });
        } finally {
          oldSecret.fill(0);
          newSecret.fill(0);
          key.fill(0);
        }
      }
    } finally {
      from.cancel();
      to.cancel();
    }

    expect(legacy.length).toBeGreaterThan(1);

    const source = await context.newPage();
    const migrationUrl = new URL('/vault-migration', previous).href;

    await source.goto(migrationUrl);

    await custodyRows(source, name, { keys: legacy, units: saved.units });

    await context.addInitScript((origin) => {
      if (location.origin === origin && window.parent !== window) {
        window.addEventListener('message', (event) => {
          if (event.source === window.parent && event.data?.action === 'read') {
            document.documentElement.dataset['migrationNonce'] = event.data.nonce;
          }
        });
      }
    }, previous.origin);

    const [bridge, unlock] = await Promise.all([page.waitForResponse(migrationUrl), page.goto(personal)]);

    expect(bridge.ok()).toBe(true);
    expect(unlock?.ok()).toBe(true);
    const iframe = page.locator(`iframe[src^="${migrationUrl}#"]`);
    const migration = iframe.contentFrame().locator('html');
    const pinField = page.getByLabel('Local unlock PIN', { exact: true });

    // eslint-disable-next-line playwright/no-conditional-in-test -- WebKit's local fixture exercises the fallback.
    if (browserName === 'webkit') {
      await expectCustodyFallback(page, source, name, legacy);

      // eslint-disable-next-line playwright/no-conditional-expect -- The WebKit fallback ends the migration flow here.
      expect(originErrors).toEqual([]);

      return;
    }

    await expect(pinField).toBeVisible();

    // A forged origin cannot authorize deletion even if the sender reference and message fields match.
    await expect(migration).toHaveAttribute('data-migration-nonce', /[\da-f-]{36}/);

    await migration.evaluate(
      (root, { id }) => {
        const forged = new MessageEvent('message', {
          origin: location.origin,
          data: { action: 'verified', nonce: (root as HTMLElement).dataset['migrationNonce'], id },
        });

        Object.defineProperty(forged, 'source', { value: window.parent });
        dispatchEvent(forged);
      },
      { id: (legacy[0] as { id: string }).id },
    );

    const retained = await custodyRows(source, name);

    expect(retained.keys).toHaveLength(legacy.length);

    await pinField.fill('048261');

    await expectLedgerAccount(page, note);

    await expect
      .poll(async () => {
        const remaining = await custodyRows(source, name);

        return remaining.keys.length;
      })
      .toBe(0);

    await expect(iframe).toHaveCount(0);

    await page.reload();

    await expect(pinField).toBeVisible();

    await expect(iframe).toHaveCount(0);

    expect(originErrors).toEqual([]);
  },
);
