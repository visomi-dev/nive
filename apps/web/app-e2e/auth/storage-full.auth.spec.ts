import { rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

import { localCalendarDate } from '@nive/finance';
import { syncPushRequestSchema } from '@visomi-stack/shared-db';
import { chromium as chromiumLauncher, type Browser, type CDPSession, type Page, type Route } from '@playwright/test';

import { authClientHeaders, expect, signup, test as authTest, waitForRequestWindow } from './support/fixtures';
import { addExpense, createHousehold, householdHome, householdPin, householdSync } from './support/household';
import {
  createLedgerAccount,
  navigateWithinVault,
  personalTopic,
  seedLedgerMovement,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { openMoreOptions } from './support/more-options';
import { capture } from './support/site-data-eviction';
import { encryptedLedger } from './support/sync-retry';

const original = 'Libros de prueba';
const unchanged = 'Fruta de prueba';
const edited = 'Libros actualizados';
const personalPin = '072461';
const updatedAmount = '18';
const english = process.env['STORAGE_FULL_LOCALE'] === 'en';
const locale = english ? 'en' : 'es';
const pinLabel = english ? 'Your PIN' : 'Tu PIN';
const synced = english ? 'Your data is synced' : 'Tus datos están sincronizados';
const unsavedMessage = english
  ? "This change isn't saved yet. Keep Nive open until you're back online."
  : 'Este cambio aún no se guarda. No cierres Nive hasta que vuelva internet.';
const pushPath = '**/sync/push';

const test = authTest.extend({
  context: async (
    { context, browserName, baseURL, viewport, deviceScaleFactor, reducedMotion, serviceWorkers },
    use,
    info,
  ) => {
    if (browserName !== 'chromium') {
      await use(context);

      return;
    }

    const profile = info.outputPath('chromium-quota-profile');
    const persistent = await chromiumLauncher.launchPersistentContext(profile, {
      channel: 'chromium',
      baseURL,
      viewport,
      deviceScaleFactor,
      reducedMotion,
      serviceWorkers,
    });

    try {
      await use(persistent);
    } finally {
      await persistent.close();

      await rm(profile, { recursive: true, force: true });
    }
  },
});

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  reducedMotion: 'reduce',
  actionTimeout: 15_000,
});

test.beforeEach(async ({ context }) => {
  await context.route('**://www.gonive.com/**', (route) => route.abort());
});

test(
  'Personal keeps saved expenses when a local edit hits the storage quota',
  { tag: ['@personal', '@sync'] },
  async ({ page, browser, browserName }) => {
    test.setTimeout(300_000);
    const account = 'Cuenta de prueba';
    const date = localCalendarDate();

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', personalPin);

    await waitForRequestWindow(25);

    await createLedgerAccount(page, account);

    await seedLedgerMovement(page, account, { kind: 'expense', date, amountMinor: '850', note: original });

    await seedLedgerMovement(page, account, { kind: 'expense', date, amountMinor: '725', note: unchanged });

    await waitForRequestWindow(24);

    await openSpace(page, 'personal', personalPin);

    await exerciseQuota(page, browser, browserName === 'chromium', 'personal', personalPin);

    await expect(vaultSync(page)).toHaveText(synced);
  },
);

test(
  'Household keeps saved expenses when a local edit hits the storage quota',
  { tag: ['@household', '@sync'] },
  async ({ page, browser, browserName }) => {
    test.setTimeout(300_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', personalPin);

    await householdHome(page);

    await createHousehold(page, { name: 'Casa del Fresno', owner: 'Lucía de prueba' });

    await waitForRequestWindow(25);

    await addExpense(page, original);

    await addExpense(page, unchanged);

    await waitForRequestWindow(24);

    await openSpace(page, 'household', householdPin);

    await exerciseQuota(page, browser, browserName === 'chromium', 'household', householdPin);

    await expect(vaultSync(page)).toHaveText(synced);
  },
);

type Space = 'personal' | 'household';

async function openSpace(page: Page, space: Space, pin: string) {
  await waitForRequestWindow(24);

  await page.goto(`/app/${locale}/${space}`);

  await expect(page.getByLabel(pinLabel, { exact: true })).toBeVisible(householdSync);

  await page.getByLabel(pinLabel, { exact: true }).fill(pin);

  await expect(vaultSync(page)).toHaveText(synced, householdSync);
}

async function movementList(page: Page, space: Space) {
  if (space === 'personal') {
    await personalTopic(page, 'movements');
  } else if (!new URL(page.url()).pathname.endsWith('/household')) {
    await navigateWithinVault(page, `/app/${locale}/household`);
  }
}

function movementRow(page: Page, space: Space, note: string) {
  return space === 'personal'
    ? page.locator('[data-movement-row]').filter({ hasText: note })
    : page.getByRole('link', { name: new RegExp(note) });
}

function movementEditorCopy(space: Space) {
  const personalCopy = english ? { note: 'Note', save: 'Save changes' } : { note: 'Nota', save: 'Guardar cambios' };
  const householdCopy = english
    ? { note: 'Description', save: 'Save transaction' }
    : { note: 'Descripción', save: 'Guardar movimiento' };

  return space === 'personal' ? personalCopy : householdCopy;
}

async function editMovement(page: Page, space: Space, from: string, to: string) {
  await movementList(page, space);

  const personal = space === 'personal';
  const copy = movementEditorCopy(space);
  const row = movementRow(page, space, from);

  await (personal ? row.getByRole('link') : row).click();

  const menu = await openMoreOptions(personal ? page.locator('app-personal-movements section') : page);

  await menu.getByRole(personal ? 'button' : 'link', { name: english ? 'Edit' : 'Editar', exact: true }).click();

  const note = page.getByLabel(copy.note, { exact: true });

  await expect(note).toHaveValue(from);

  await note.fill(to);

  await page.getByLabel(english ? 'Amount' : 'Monto', { exact: true }).fill(updatedAmount);

  await page.getByRole('button', { name: copy.save, exact: true }).click();
}

async function expectMovement(page: Page, space: Space, note: string, previous: string) {
  await movementList(page, space);

  const row = movementRow(page, space, note);

  await expect(row).toHaveCount(1, householdSync);

  await expect(row).toContainText('$18');

  await expect(movementRow(page, space, previous)).toHaveCount(0);

  await expect(movementRow(page, space, unchanged)).toContainText(space === 'personal' ? '$7.25' : '$8.50');
}

async function exerciseQuota(page: Page, browser: Browser, chromium: boolean, space: Space, pin: string) {
  // Start a fresh browser context from a copy taken before any quota edit.
  const storageState = await page.context().storageState({ indexedDB: true });
  const witness = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    extraHTTPHeaders: authClientHeaders(),
    storageState,
    serviceWorkers: 'block',
  });

  await witness.route('**://www.gonive.com/**', (route) => route.abort());

  const other = await witness.newPage();
  const notice = page.getByRole('status').filter({ hasText: unsavedMessage });
  const continued = 'Libros sin interrupción';
  const waiting = 'Libros al reconectar';
  const recovered = 'Libros con espacio';
  const before = await encryptedLedger(page);
  let quota = await failQuota(page, chromium);

  try {
    const push = await holdOnlinePush(page);

    try {
      await editMovement(page, space, original, edited);

      await push.requested;

      await expect.poll(quota.errors).toContain('QuotaExceededError');

      await expect(notice).toHaveCount(0);

      const protection = await unloadProtected(page);

      expect(protection).toBe(true);
    } finally {
      push.release();
    }

    await expect(vaultSync(page)).toHaveText(synced, householdSync);

    await expect(notice).toHaveCount(0);

    const whileFull = await encryptedLedger(page);

    expect(isDeepStrictEqual(unitRecords(whileFull), unitRecords(before))).toBe(true);

    await expect(page.getByLabel(pinLabel, { exact: true })).toHaveCount(0);

    await expectMovement(page, space, edited, original);

    if (space === 'personal') {
      await expect(
        page.getByText(english ? 'Saved to your data.' : 'Guardado en tus datos.', { exact: true }),
      ).toBeVisible();
    }

    await movementRow(page, space, edited).scrollIntoViewIfNeeded();

    await capture(page, `${space}-saved-online`);

    await openSpace(other, space, pin);

    await expectMovement(other, space, edited, original);

    // Keep the disk full through the reload and verify the change arrives from the server.
    if (!chromium) {
      await quota.restore();
    }

    await openSpace(page, space, pin);

    await expectMovement(page, space, edited, original);

    if (!chromium) {
      const injectedQuota = await failQuota(page, false);

      quota = injectedQuota;
    }

    await waitForRequestWindow(30);

    const bodies: string[] = [];
    const loseResponse = async (route: Route) => {
      bodies.push(route.request().postData()!);

      if (bodies.length === 1) {
        const response = await route.fetch();

        expect(response.ok()).toBe(true);

        await route.abort('failed');
      } else {
        expect(bodies.at(-1) === bodies[0]).toBe(true);

        await route.continue();
      }
    };

    await page.route(pushPath, loseResponse);

    await editMovement(page, space, edited, continued);

    await expect.poll(() => bodies.length, householdSync).toBeGreaterThan(1);

    await expect(vaultSync(page)).toHaveText(synced, householdSync);

    await page.unroute(pushPath, loseResponse);

    await waitForRequestWindow(30);

    const unavailable = (route: Route) => route.abort('failed');

    if (space === 'personal') {
      await page.context().setOffline(true);
    } else {
      await page.route(pushPath, unavailable);
    }

    await editMovement(page, space, continued, waiting);

    await expect(notice).toBeVisible(householdSync);

    await expect(notice).toHaveCount(1);

    await expect(page.getByLabel(pinLabel, { exact: true })).toHaveCount(0);

    const protectedEdit = await unloadProtected(page);

    expect(protectedEdit).toBe(true);

    if (space === 'household') {
      await expect(page.getByRole('button', { name: movementEditorCopy(space).save, exact: true })).toBeDisabled();
    }

    await capture(page, `${space}-offline-notice`);

    await waitForRequestWindow(24);

    await lockWithHeldWrite(page);

    await expect(notice).toBeVisible();

    const protectedWhileLocked = await unloadProtected(page);

    expect(protectedWhileLocked).toBe(true);

    if (space === 'personal') {
      await page.context().setOffline(false);
    } else {
      await page.unroute(pushPath, unavailable);
    }

    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));

    await page.getByLabel(pinLabel, { exact: true }).fill(pin);

    await expect(vaultSync(page)).toHaveText(synced, householdSync);

    await expect(notice).toHaveCount(0, householdSync);

    await expect.poll(() => unloadProtected(page), householdSync).toBe(false);

    await expectMovement(page, space, waiting, continued);

    await openSpace(other, space, pin);

    await expectMovement(other, space, waiting, continued);
  } finally {
    await page.context().setOffline(false);

    await quota.restore();

    await witness.close();
  }

  if (chromium) {
    await expect
      .poll(() => checkIndexedDbQuota(page), { timeout: 40_000, intervals: [1_000, 2_000, 4_000] })
      .toBeNull();

    await page.evaluate(() => {
      indexedDB.deleteDatabase('e2e-quota-probe');
    });
  }

  await waitForRequestWindow(18);

  const pushed = page.waitForResponse(
    (response) => response.ok() && response.url().endsWith('/sync/push'),
    householdSync,
  );

  await editMovement(page, space, waiting, recovered);

  const receipt = await pushed;
  const { writes } = syncPushRequestSchema.parse(receipt.request().postDataJSON());

  const save = page.getByRole('button', { name: movementEditorCopy(space).save, exact: true });

  await expect(save).toHaveCount(0, householdSync);

  await expect(vaultSync(page)).toHaveText(synced, householdSync);

  await expectMovement(page, space, recovered, waiting);

  const after = await encryptedLedger(page);
  const units = unitRecords(after).flatMap(({ values }) => values);

  expect(after.flatMap(({ store, values }) => (store === 'outbox' ? values : []))).toHaveLength(0);
  expect(writes.every(({ envelope }) => units.some((unit) => isDeepStrictEqual(unit, envelope)))).toBe(true);
}

async function holdOnlinePush(page: Page) {
  let release!: () => void;
  let reportRequest!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    reportRequest = resolve;
  });

  await page.route(
    pushPath,
    async (request) => {
      const response = await request.fetch();

      expect(response.ok()).toBe(true);
      reportRequest();

      await held;

      await request.fulfill({ response });
    },
    { times: 1 },
  );

  return { requested, release };
}

function unloadProtected(page: Page) {
  return page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });

    window.dispatchEvent(event);

    return event.defaultPrevented;
  });
}

async function lockWithHeldWrite(page: Page) {
  // Page visibility changes invoke the real vault lock without replacing the document.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));

  await expect(page.getByLabel(pinLabel, { exact: true })).toBeVisible(householdSync);
}

function unitRecords(rows: Awaited<ReturnType<typeof encryptedLedger>>) {
  return rows.filter(({ store }) => store === 'units');
}

async function failQuota(page: Page, chromium: boolean) {
  const origin = new URL(page.url()).origin;
  let cdp: CDPSession | undefined;

  if (chromium) {
    const session = await page.context().newCDPSession(page);

    cdp = session;

    await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });

    const limited = await cdp.send('Storage.getUsageAndQuota', { origin });

    expect(limited).toMatchObject({ overrideActive: true, quota: 1 });

    // Chromium can briefly keep using the allowance cached by previous IndexedDB writes.
    await expect
      .poll(() => checkIndexedDbQuota(page), { timeout: 40_000, intervals: [1_000, 2_000, 4_000] })
      .toBe('QuotaExceededError');
  }

  const state = await page.evaluateHandle((nativeQuota) => {
    const errors: string[] = [];
    const { put } = IDBObjectStore.prototype;

    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      const transaction = this.transaction;

      if (!nativeQuota && transaction.db.name.startsWith('visomi-sync:')) {
        const error = new DOMException('Synthetic IndexedDB storage quota reached', 'QuotaExceededError');

        errors.push(error.name);

        throw error;
      }

      const request = put.apply(this, args);

      if (nativeQuota && transaction.db.name.startsWith('visomi-')) {
        request.addEventListener('error', () => {
          if (request.error) {
            errors.push(request.error.name);
          }
        });
        transaction.addEventListener('abort', () => {
          if (transaction.error) {
            errors.push(transaction.error.name);
          }
        });
      }

      return request;
    };

    return {
      errors,
      restore: () => {
        IDBObjectStore.prototype.put = put;
      },
    };
  }, chromium);

  let restored = false;

  return {
    errors: () => state.evaluate(({ errors }) => errors),
    restore: async () => {
      if (restored) {
        return;
      }

      restored = true;

      if (cdp) {
        await cdp.send('Storage.overrideQuotaForOrigin', { origin });

        await cdp.detach();
      } else {
        await state.evaluate(({ restore }) => restore());
      }

      await state.dispose();
    },
  };
}

function checkIndexedDbQuota(page: Page) {
  return page.evaluate(
    () =>
      new Promise<string | null>((resolve) => {
        const open = indexedDB.open('e2e-quota-probe', 1);

        open.onupgradeneeded = () => open.result.createObjectStore('probe');
        open.onerror = () => resolve(open.error?.name ?? null);
        open.onsuccess = () => {
          const database = open.result;
          const transaction = database.transaction('probe', 'readwrite');

          transaction.objectStore('probe').put(new Uint8Array(4096), 'quota');
          transaction.oncomplete = () => {
            database.close();
            resolve(null);
          };
          transaction.onabort = () => {
            database.close();
            resolve(transaction.error?.name ?? null);
          };
        };
      }),
  );
}
