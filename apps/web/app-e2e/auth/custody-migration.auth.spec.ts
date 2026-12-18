import type { Page } from '@playwright/test';
import { wrappedKeySchema } from '@visomi-stack/shared-db';
import { PinUnlock, WebCryptoCipher } from '@visomi-stack/web-frontend-db';

import { expect, saveRecoveryKey, signup, surfaceURL, test } from './support/fixtures';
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

test(
  'copies legacy custody in a top-level popup and deletes it after PIN unlock',
  {
    tag: '@vault-unlock',
  },
  async ({ page, context, baseURL }) => {
    const originErrors: string[] = [];

    page.on('console', (message) => {
      const text = message.text();

      if (/unable to post message|target origin .* does not match/i.test(text)) {
        originErrors.push(text);
      }
    });

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/en/vault');

    await page.getByRole('button', { name: 'Set up my vault', exact: true }).click();

    await page.getByRole('button', { name: 'Use a PIN on this device', exact: true }).click();

    await page.getByLabel('Local unlock PIN', { exact: true }).fill('048261');

    await page.getByLabel('Confirm your new PIN', { exact: true }).fill('048261');

    await page.getByRole('button', { name: 'Set up with PIN', exact: true }).click();

    await saveRecoveryKey(page);

    await publishLedgerAccount(page, note);

    const personal = page.url();
    const previous = new URL(surfaceURL(baseURL!, 'legacy', '/'));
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

    await page.goto('/en/vault');

    await page.getByRole('button', { name: 'Open your vault', exact: true }).click();

    await expect(page.getByRole('link', { name: 'Link a device', exact: true })).toBeVisible();

    const copy = page.getByRole('button', { name: 'Copy vault data from this browser' });

    await page.evaluate(() => {
      const open = window.open;

      window.open = () => {
        window.open = open;

        return null;
      };
    });

    await copy.click();

    await expect(page.getByText(/We couldn’t copy a vault you can open with a PIN/)).toBeVisible();

    const retainedAfterFailure = await custodyRows(source, name);

    expect(retainedAfterFailure.keys).toEqual(legacy);

    await page.evaluate((origin) => {
      window.addEventListener('message', (event) => {
        if (event.origin !== origin || typeof event.data !== 'string' || !event.data.startsWith('{')) {
          return;
        }

        const message = JSON.parse(event.data) as { action?: string; nonce?: string };

        if (message.action === 'snapshot' && message.nonce) {
          document.documentElement.dataset['migrationNonce'] = message.nonce;
        }
      });
    }, previous.origin);

    const [popup] = await Promise.all([page.waitForEvent('popup'), copy.click()]);

    await expect(popup).toHaveURL(`${migrationUrl}?lang=en`);

    const pinField = page.getByLabel('Local unlock PIN', { exact: true });

    await expect(pinField).toBeVisible({ timeout: 12000 });

    const retainedBeforeUnlock = await custodyRows(source, name);

    expect(retainedBeforeUnlock.keys).toEqual(legacy);

    // A forged origin cannot authorize deletion even if the sender reference and message fields match.
    const root = page.locator('html');

    await expect(root).toHaveAttribute('data-migration-nonce', /[\da-f-]{36}/);

    const migrationNonce = await root.getAttribute('data-migration-nonce');

    await popup.evaluate(
      ({ id, nonce }) => {
        const forged = new MessageEvent('message', {
          origin: location.origin,
          data: { action: 'verified', nonce, id },
        });

        Object.defineProperty(forged, 'source', { value: window.opener });
        dispatchEvent(forged);
      },
      { id: (legacy[0] as { id: string }).id, nonce: migrationNonce },
    );

    const retained = await custodyRows(source, name);

    expect(retained.keys).toHaveLength(legacy.length);

    await pinField.fill('048261');

    await expect(page.getByRole('link', { name: 'Create a new passkey', exact: true })).toBeVisible();

    await expect
      .poll(async () => {
        const remaining = await custodyRows(source, name);

        return remaining.keys.length;
      })
      .toBe(0);

    expect(popup.isClosed()).toBe(true);

    await page.goto(personal);

    await pinField.fill('048261');

    await expectLedgerAccount(page, note);

    await page.reload();

    await expect(pinField).toBeVisible();

    expect(popup.isClosed()).toBe(true);

    expect(originErrors).toEqual([]);
  },
);
