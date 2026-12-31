import { join } from 'node:path';

import type { Page } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';
import { createHousehold, householdHome, householdPin } from './support/household';
import { personalTopic, setupPersonalVault, vaultSync } from './support/ledger';

const saveNotice = (page: Page) => page.locator('[data-finance-save-notice]');
const noticeText = (page: Page) => saveNotice(page).getByRole('alert');
const navigation = (page: Page) =>
  page.getByRole('navigation', { name: /^(Primary navigation|Navegación principal)$/ });

async function holdFirstSaveRead(page: Page) {
  // The old workspace must close while the accepted save is still reading its outbox.
  const gate = await page.evaluateHandle(() => {
    const state = { release: null as (() => void) | null };
    let submitted = false;

    document.addEventListener('submit', () => (submitted = true), { capture: true, once: true });

    const get = IDBObjectStore.prototype.get;

    IDBObjectStore.prototype.get = function (...args: Parameters<typeof get>) {
      const request = get.apply(this, args);

      if (submitted && this.name === 'outbox') {
        IDBObjectStore.prototype.get = get;
        request.addEventListener(
          'success',
          (event) => {
            event.stopImmediatePropagation();
            state.release = () => request.dispatchEvent(new Event('success'));
          },
          { once: true },
        );
      }

      return request;
    };

    return state;
  });

  return {
    wait: () => expect.poll(() => gate.evaluate((state) => Boolean(state.release))).toBe(true),
    release: async () => {
      await gate.evaluate((state) => state.release?.());

      await gate.dispose();
    },
  };
}

test('reports an interrupted Personal account save after leaving Personal', { tag: '@personal' }, async ({ page }) => {
  const name = 'Synthetic interrupted account';

  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin');

  await personalTopic(page, 'accounts');

  await page.getByRole('link', { name: 'Add account', exact: true }).click();

  await page.getByLabel('Account name', { exact: true }).fill(name);

  await page.getByLabel('Opening amount', { exact: true }).fill('15');

  const read = await holdFirstSaveRead(page);

  await page.getByRole('button', { name: 'Add account', exact: true }).click();

  await read.wait();

  await navigation(page).getByRole('link', { name: 'Menu', exact: true }).click();

  await expect(page).toHaveURL(/\/menu(?:[?#]|$)/);

  await read.release();

  await expect(noticeText(page)).toHaveText('Your change wasn’t saved. Try again in Personal.');

  await saveNotice(page).getByRole('button', { name: 'Dismiss', exact: true }).click();

  await expect(saveNotice(page)).toHaveCount(0);

  await navigation(page).getByRole('link', { name: 'Personal', exact: true }).click();

  await reopenPersonal(page);

  await personalTopic(page, 'accounts');

  await expect(page.getByText(name, { exact: true })).toHaveCount(0);
});

test.describe('interrupted Household save on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });

  test('reports the interruption after Household is unlocked', { tag: '@household' }, async ({ page }) => {
    const description = 'Gasto de prueba sin guardar';
    const pin = page.getByLabel('Tu PIN', { exact: true });
    const synced = () => expect(vaultSync(page)).toHaveText('Tus datos están sincronizados');

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', '072461');

    await householdHome(page);

    await createHousehold(page, { name: 'Casa del Fresno', owner: 'Lucía' });

    await page.clock.install();

    await page.goto('/app/es/household');

    await pin.fill(householdPin);

    await synced();

    await page.getByRole('link', { name: 'Agregar gasto', exact: true }).click();

    await page.getByLabel('Monto', { exact: true }).fill('18');

    await page.getByLabel('Descripción', { exact: true }).fill(description);

    const read = await holdFirstSaveRead(page);

    await page.getByRole('button', { name: 'Guardar movimiento', exact: true }).click();

    await read.wait();

    await page.clock.fastForward(5 * 60_000 + 1);

    await expect(pin).toBeVisible();

    await read.release();

    await expect(saveNotice(page)).toHaveCount(0);

    await pin.fill(householdPin);

    await navigation(page).getByRole('link', { name: 'Hogar', exact: true }).click();

    await synced();

    await expect(noticeText(page)).toHaveText('Tu cambio no se guardó. Vuelve a intentarlo en Hogar.');

    await expect(page.getByText(description, { exact: true })).toHaveCount(0);

    const close = saveNotice(page).getByRole('button', { name: 'Cerrar', exact: true });

    await expect(saveNotice(page)).toBeInViewport({ ratio: 1 });

    await expect(close).toBeInViewport({ ratio: 1 });

    await captureHouseholdNotice(page);

    await close.click();

    await expect(saveNotice(page)).toHaveCount(0);
  });
});

async function captureHouseholdNotice(page: Page) {
  const directory = process.env['FINANCE_SAVE_CAPTURE_DIR'];

  if (directory && test.info().project.name === 'auth-chromium') {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });

      await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

      await page.evaluate(() => document.fonts.ready);

      await page.screenshot({ path: join(directory, `household-es-390-${colorScheme}.png`), animations: 'disabled' });
    }
  }
}

async function reopenPersonal(page: Page) {
  const accountTopic = page
    .locator('app-personal-index')
    .getByRole('heading', { name: 'Personal', exact: true, level: 1 });
  const pin = page.getByLabel('Your PIN', { exact: true });

  await expect(accountTopic.or(pin).first()).toBeVisible();

  const locked = await pin.isVisible();

  if (locked) {
    await pin.fill('048261');
  }
}
