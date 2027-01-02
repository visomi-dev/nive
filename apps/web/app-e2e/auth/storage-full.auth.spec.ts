import { rm } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

import { localCalendarDate } from '@nive/finance';
import { chromium as chromiumLauncher, type CDPSession, type Locator, type Page } from '@playwright/test';

import { expect, signup, test as authTest, waitForRequestWindow } from './support/fixtures';
import { addExpense, createHousehold, householdHome, householdPin, householdSync } from './support/household';
import {
  createLedgerAccount,
  personalTopic,
  seedLedgerMovement,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { openMoreOptions } from './support/more-options';
import { capture, expectVaultCopyFits } from './support/site-data-eviction';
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
const editorMessage = english
  ? 'Your browser ran out of space before saving the change. Keep this form open and try saving again when there’s room.'
  : 'Tu navegador se quedó sin espacio y no guardó el cambio. Deja abierto el formulario y vuelve a guardar cuando haya espacio.';
const unlockMessage = english
  ? 'Your browser ran out of space before saving the change. Free up space, unlock your vault, and make the change again.'
  : 'Tu navegador se quedó sin espacio y no guardó el cambio. Libera espacio, desbloquea tu bóveda y vuelve a hacer el cambio.';
const checkNarrowCopy = english || Boolean(process.env['SITE_DATA_EVICTION_CAPTURE_DIR']);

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
  async ({ page, browserName }) => {
    test.setTimeout(180_000);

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

    const row = (note: string) => page.locator('[data-movement-row]').filter({ hasText: note });
    const openEditor = async () => {
      await personalTopic(page, 'movements');

      await expect(row(original)).toContainText('$8.50');

      await expect(row(unchanged)).toContainText('$7.25');

      await row(original).getByRole('link').click();

      const options = await openMoreOptions(page.locator('app-personal-movements section'));

      await options.getByRole('button', { name: english ? 'Edit' : 'Editar', exact: true }).click();
    };

    await openEditor();

    const scope = page.locator('app-personal-movements');

    await rejectAndRetryEdit(page, browserName === 'chromium', {
      space: 'personal',
      noteLabel: english ? 'Note' : 'Nota',
      saveLabel: english ? 'Save changes' : 'Guardar cambios',
      alert: scope.getByRole('alert'),
      success: english ? 'Saved to your data.' : 'Guardado en tus datos.',
      reopen: async () => {
        await openSpace(page, 'personal', personalPin);

        await openEditor();
      },
    });

    await waitForRequestWindow(16);

    await openSpace(page, 'personal', personalPin);

    await personalTopic(page, 'movements');

    await expect(row(edited)).toHaveCount(1);

    await expect(row(edited)).toContainText('$18');

    await expect(row(unchanged)).toContainText('$7.25');

    await expect(row(original)).toHaveCount(0);
  },
);

test(
  'Household keeps saved expenses when a local edit hits the storage quota',
  { tag: ['@household', '@sync'] },
  async ({ page, browserName }) => {
    test.setTimeout(180_000);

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

    const row = (note: string) => page.getByRole('link', { name: new RegExp(note) });
    const openEditor = async () => {
      await expect(row(original)).toContainText('$8.50');

      await expect(row(unchanged)).toContainText('$8.50');

      await row(original).click();

      const options = await openMoreOptions(page);

      await options.getByRole('link', { name: english ? 'Edit' : 'Editar', exact: true }).click();
    };

    await openEditor();

    await rejectAndRetryEdit(page, browserName === 'chromium', {
      space: 'household',
      noteLabel: english ? 'Description' : 'Descripción',
      saveLabel: english ? 'Save transaction' : 'Guardar movimiento',
      alert: page.locator('app-household-ledger-view').getByRole('alert'),
      reopen: async () => {
        await openSpace(page, 'household', householdPin);

        await openEditor();
      },
    });

    await waitForRequestWindow(16);

    await openSpace(page, 'household', householdPin);

    await expect(row(edited)).toHaveCount(1);

    await expect(row(edited)).toContainText('$18');

    await expect(row(unchanged)).toContainText('$8.50');

    await expect(row(original)).toHaveCount(0);
  },
);

async function openSpace(page: Page, space: 'personal' | 'household', pin: string) {
  await page.goto(`/app/${locale}/${space}`);

  await page.getByLabel(pinLabel, { exact: true }).fill(pin);

  await expect(vaultSync(page)).toHaveText(synced, householdSync);
}

async function rejectAndRetryEdit(
  page: Page,
  chromium: boolean,
  options: {
    space: string;
    noteLabel: string;
    saveLabel: string;
    alert: Locator;
    success?: string;
    reopen: () => Promise<void>;
  },
) {
  const { space, noteLabel, saveLabel, alert, success } = options;
  const note = page.getByLabel(noteLabel, { exact: true });
  const amount = page.getByLabel(english ? 'Amount' : 'Monto', { exact: true });
  const save = page.getByRole('button', { name: saveLabel, exact: true });
  const saved = page.getByText(success ?? edited, { exact: true }).first();
  const locked = page.getByRole('status').filter({ hasText: unlockMessage });

  await expect(note).toHaveValue(original);

  await note.fill(edited);

  await amount.fill(updatedAmount);

  const previous = await encryptedLedger(page);
  const units = previous.filter(({ store }) => store === 'units').flatMap(({ values }) => values);
  const outbox = previous.filter(({ store }) => store === 'outbox').flatMap(({ values }) => values);

  expect(units.length).toBeGreaterThan(0);
  expect(outbox).toHaveLength(0);

  let pushes = 0;

  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/sync/push')) {
      pushes += 1;
    }
  });

  const quota = await failQuota(page, chromium);

  try {
    await save.click();

    await expect.poll(quota.errors).toContain('QuotaExceededError');

    if (chromium) {
      await expect(locked).toHaveText(unlockMessage);

      await expect(page.getByLabel(pinLabel, { exact: true })).toBeVisible();

      await expect(save).toHaveCount(0);
    } else {
      await expect(alert).toHaveText(editorMessage);

      await expect(note).toHaveValue(edited);

      await expect(amount).toHaveValue(updatedAmount);

      await expect(save).toBeEnabled();

      await alert.scrollIntoViewIfNeeded();
    }

    const afterRejection = await encryptedLedger(page);

    expect(
      isDeepStrictEqual(ledgerRecordState(afterRejection), ledgerRecordState(previous)),
      'Saved ledger records and outbox after the rejected edit',
    ).toBe(true);
    expect(pushes).toBe(0);

    if (checkNarrowCopy) {
      await expectVaultCopyFits(page, chromium ? locked : alert);
    }

    await capture(page, `${space}-quota-error`);
  } finally {
    await quota.restore();
  }

  if (chromium) {
    await waitForRequestWindow(22);

    await options.reopen();

    await expect(note).toHaveValue(original);

    await note.fill(edited);

    await amount.fill(updatedAmount);
  }

  await save.click();

  await expect(save).toHaveCount(0, householdSync);

  await expect(saved).toBeVisible(householdSync);

  await expect(alert.filter({ hasText: editorMessage })).toHaveCount(0);

  await expect(vaultSync(page)).toHaveText(synced, householdSync);

  expect(pushes).toBeGreaterThan(0);
}

function ledgerRecordState(stores: Awaited<ReturnType<typeof encryptedLedger>>) {
  return stores
    .filter(({ store }) => store === 'units' || store === 'outbox')
    .map((store) => JSON.stringify(store))
    .sort();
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

      if (!nativeQuota && this.name === 'outbox' && transaction.db.name.startsWith('visomi-sync:')) {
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

  return {
    errors: () => state.evaluate(({ errors }) => errors),
    restore: async () => {
      if (cdp) {
        await cdp.send('Storage.overrideQuotaForOrigin', { origin });

        await cdp.detach();

        await page.evaluate(() => {
          indexedDB.deleteDatabase('e2e-quota-probe');
        });
      }

      await state.evaluate(({ restore }) => restore());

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
