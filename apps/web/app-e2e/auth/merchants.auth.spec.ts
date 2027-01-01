import { join } from 'node:path';

import { localCalendarDate, merchantWritesEnabled } from '@nive/finance';
import type { BrowserContext, Locator, Page } from '@playwright/test';

import { authClientHeaders, expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold, householdHome, householdPin } from './support/household';
import {
  createLedgerAccount,
  navigateWithinVault,
  seedLedgerMovement,
  setupPersonalVault,
  vaultSync,
} from './support/ledger';
import { seedMerchantCapture, stepCapturePeriod } from './support/merchant-captures';
import { openMoreOptions, openOverviewShortcuts } from './support/more-options';

const captureDir = process.env['VIS737_CAPTURES_DIR'];
const locale = captureDir ? 'es' : 'en';
const pin = householdPin;
const first = 'Mercado Aurora';
const next = 'Pan del Cometa';
const unlinked = 'Taller Rueda Nube';
const copyNote = 'Despensa de prueba';
const word = (en: string, es: string) => (locale === 'es' ? es : en);
const merchants = word('Merchants', 'Comercios');
const add = word('Add merchant', 'Agregar comercio');
const noMerchant = word('No merchant', 'Sin comercio');
const saveMerchant = word('Save merchant', 'Guardar comercio');
const synced = word('Your data is synced', 'Tus datos están sincronizados');
const exact = (name: string) => ({ name, exact: true });
const url = (path: string) => `/app/${locale}/${path}`;
const directory = (page: Page) => page.locator('app-merchant-directory');
const merchantRow = (page: Page, name: string) => directory(page).getByRole('link', { name: new RegExp(`^${name}`) });
const expenseMerchant = (page: Page) => page.locator('app-expense-merchant');

test.use({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });

async function capture(
  page: Page,
  scene: string,
  width = 390,
  colorScheme: 'light' | 'dark' = 'light',
  anchor?: Locator,
) {
  if (!captureDir) {
    return;
  }

  // The capture journey is longer than the regular one and shares its request budget.
  test.setTimeout(240_000);

  await page.setViewportSize({ width, height: 844 });

  await page.emulateMedia({ colorScheme });

  await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

  await page.evaluate(() => document.fonts.ready);

  if (anchor) {
    await anchor.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  }

  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

  expect(scrollWidth).toBeLessThanOrEqual(width);

  await page.screenshot({ path: join(captureDir, `${scene}-${width}-${colorScheme}.png`), animations: 'disabled' });

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light' });

  await waitForRequestWindow(16);
}

async function personalSetup(page: Page) {
  const account = await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await createLedgerAccount(page, 'Efectivo de prueba');

  return account;
}

async function enterSpace(page: Page, space: 'personal' | 'household', reload = false) {
  const ready = page.getByRole(
    'button',
    exact(
      space === 'personal'
        ? word('Personal shortcuts', 'Atajos de Personal')
        : word('Household shortcuts', 'Atajos de Hogar'),
    ),
  );

  if (reload) {
    await page.goto(url(space));
  } else {
    const primary = page.getByRole('navigation', exact(word('Primary navigation', 'Navegación principal')));
    const label = space === 'personal' ? 'Personal' : word('Household', 'Hogar');

    await primary.getByRole('link', exact(label)).click();
  }

  const key = page.getByLabel(word('Your PIN', 'Tu PIN'), { exact: true });

  await expect(ready.or(key).filter({ visible: true })).toBeVisible();

  const needsPin = await key.isVisible();

  if (needsPin) {
    await key.fill(pin);
  }

  await expect(ready).toBeVisible();
}

async function openDirectory(page: Page, space: 'personal' | 'household', menuCapture?: string) {
  const menu = await openOverviewShortcuts(page, space);
  const entry = menu.getByRole('link', exact(merchants));

  if (menuCapture) {
    await capture(page, menuCapture);
  }

  await entry.click();

  await expect(directory(page).getByRole('heading', exact(merchants))).toBeVisible();
}

async function addMerchant(page: Page, name: string, alias?: string) {
  await directory(page).getByRole('link', exact(add)).click();

  await directory(page).getByLabel(word('Name', 'Nombre'), { exact: true }).fill(name);

  if (alias) {
    await page.getByRole('button', exact(word('Add another name', 'Agregar otro nombre'))).click();

    await page.getByLabel(word('Other name 1', 'Otro nombre 1'), { exact: true }).fill(alias);
  }

  await page.getByRole('button', exact(saveMerchant)).click();

  await expect(directory(page).getByRole('heading', exact(name))).toBeVisible();

  expect(new URL(page.url()).pathname).toMatch(/\/merchants\/detail$/);
  expect(new URL(page.url()).search).toBe('');
  expect(new URL(page.url()).hash).toMatch(/^#[0-9a-f-]{36}$/);
}

async function personalExpense(page: Page, label: string) {
  await navigateWithinVault(page, url('personal/movements/add/expense'));

  const form = page.locator('app-movement-editor');

  await form.getByLabel(word('Amount', 'Monto'), { exact: true }).fill('42.50');

  await form.getByText(word('Change note, account or date', 'Cambiar nota, cuenta o fecha'), { exact: true }).click();

  await form.getByLabel(word('Note', 'Nota'), { exact: true }).fill(label);

  return form;
}

async function householdExpense(page: Page, label: string) {
  const addExpense = page.getByRole('link', exact(word('Add expense', 'Agregar gasto')));

  if (!new URL(page.url()).pathname.endsWith('/household/expenses')) {
    await enterSpace(page, 'household');
  }

  await addExpense.click();

  await page.getByLabel(word('Amount', 'Monto'), { exact: true }).fill('24.50');

  await page.getByLabel(word('Description', 'Descripción'), { exact: true }).fill(label);
}

async function picker(page: Page, search: string, usingKeyboard = false) {
  const trigger = expenseMerchant(page).getByRole('button', { name: locale === 'es' ? /^Comercio/ : /^Merchant/ });

  if (usingKeyboard) {
    await trigger.press('Enter');
  } else {
    await trigger.click();
  }

  const dialog = page.getByRole('dialog', exact(word('Choose a merchant', 'Elige un comercio')));
  const input = dialog.getByLabel(word('Search merchants', 'Buscar comercios'), { exact: true });

  await expect(input).toBeFocused();

  await input.fill(search);

  return dialog;
}

async function archive(page: Page, name: string) {
  const action = word('Archive merchant', 'Archivar comercio');

  await page.getByRole('button', exact(action)).click();

  const dialog = page.getByRole('dialog', exact(word(`Archive ${name}?`, `¿Archivar ${name}?`)));

  await expect(dialog).toBeVisible();

  await capture(page, '11-archivar');

  await dialog.getByRole('button', exact(action)).click();

  await expect(directory(page).getByText(word('Archived', 'Archivado'), { exact: true })).toBeVisible();
}

async function selectCurrency(page: Page, code: string) {
  const selector = directory(page).getByRole('combobox', exact(word('Currency', 'Moneda')));

  await selector.selectOption(code);

  await expect(selector).toHaveValue(code);
}

async function reviewUnlinked(page: Page, name: string, countLabel: string) {
  await merchantRow(page, noMerchant).click();

  await page.getByRole('button', exact(word('Review past expenses', 'Revisar gastos anteriores'))).click();

  const target = page.getByRole('region', exact(word('Suggested merchants', 'Comercios sugeridos')));

  await expect(target).toContainText(name);

  await expect(target).toContainText(countLabel);

  await capture(page, '10-revisar', 390, 'light', directory(page).getByRole('heading', exact(noMerchant)));

  const link = word('Link expenses', 'Vincular gastos');

  await target.getByRole('button', exact(link)).click();

  await page.getByRole('dialog').getByRole('button', exact(link)).click();

  await expect(target).toContainText(word('No suggestions for this period.', 'No hay sugerencias para este periodo.'));
}

async function saveHousehold(page: Page, submit: Locator) {
  const pushed = page.waitForResponse(
    (response) => response.ok() && new URL(response.url()).pathname.endsWith('/sync/push'),
  );

  await submit.click();

  await pushed;

  await page.waitForURL(/\/household\/expenses(?:[?#]|$)/);

  await expect(submit).toBeHidden();

  await expect(vaultSync(page)).toHaveText(synced);
}

async function savePersonal(page: Page, form: Locator) {
  await form.getByRole('button', exact(word('Save movement', 'Guardar movimiento'))).click();

  await expect(page.locator('app-personal-movements').getByRole('status')).toHaveText(
    word('Movement saved.', 'Movimiento guardado.'),
  );

  await navigateWithinVault(page, url('personal/movements'));

  await expect(vaultSync(page)).toHaveText(synced);
}

async function addSecondCurrency(page: Page) {
  await page.locator('app-personal-accounts').getByRole('link', exact('Add account')).click();

  await page.getByRole('textbox', exact('Account name')).fill('Dólares de prueba');

  await page.getByRole('combobox', exact('Currency')).selectOption('USD');

  await page.locator('app-personal-accounts').getByRole('button', exact('Add account')).click();

  await expect(page.locator('app-personal-accounts').getByRole('status')).toHaveText('Account added.');
}

async function householdSetup(page: Page) {
  await signup(page);

  await page.goto('/app/en/personal');

  await setupPersonalVault(page, 'pin', pin);

  await householdHome(page);

  await createHousehold(page);

  await waitForRequestWindow(16);

  if (locale === 'es') {
    await enterSpace(page, 'household', true);
  }
}

async function expectDirectoryHidden(page: Page, space: 'personal' | 'household') {
  const menu = await openOverviewShortcuts(page, space);

  await expect(menu.getByRole('link', exact(merchants))).toHaveCount(0);

  await page.keyboard.press('Escape');

  await navigateWithinVault(page, url(`${space}/merchants`));

  await expect(page).toHaveURL(url(space));
}

if (merchantWritesEnabled) {
  test('opens and maintains Personal merchants', { tag: '@personal' }, async ({ page }) => {
    await personalSetup(page);

    await addSecondCurrency(page);

    await enterSpace(page, 'personal', locale === 'es');

    await openDirectory(page, 'personal', '01-menu-personal');

    await addMerchant(page, first, 'Aurora abarrotes');

    await directory(page)
      .getByRole('link', exact(word('Edit', 'Editar')))
      .click();

    await directory(page).locator('app-merchant-editor summary').click();

    await page.getByRole('button', exact(word('Add identification', 'Agregar identificación'))).click();

    await page.getByLabel(word('Number', 'Número'), { exact: true }).fill('ABC010101AB1');

    await capture(page, '05-editar');

    await page.getByRole('button', exact(saveMerchant)).click();

    await expect(directory(page).getByRole('heading', exact(first))).toBeVisible();

    await enterSpace(page, 'personal', true);

    await openDirectory(page, 'personal');

    await expect(merchantRow(page, first)).toBeVisible();

    const form = await personalExpense(page, copyNote);

    await expect(expenseMerchant(page).getByRole('button', { name: new RegExp(add) })).toBeVisible();

    await form.getByText(word('Change note, account or date', 'Cambiar nota, cuenta o fecha'), { exact: true }).click();

    await capture(page, '06-agregar-gasto');

    const dialog = await picker(page, 'Aurora abarrotes', true);

    await dialog.getByRole('button', exact(first)).press('Enter');

    const items = form.locator('app-expense-items-editor');

    await items
      .locator('summary')
      .filter({ hasText: word('Break down expense', 'Desglosar gasto') })
      .click();

    await items.getByRole('button', exact(word('Add item', 'Agregar artículo'))).click();

    await items.getByLabel(word('Item name', 'Nombre del artículo'), { exact: true }).fill('Café molido');

    await items.getByLabel(word('Item amount', 'Monto del artículo'), { exact: true }).fill('12.50');

    await savePersonal(page, form);

    await page.getByRole('link', { name: new RegExp(copyNote) }).click();

    const edit = await openMoreOptions(page);

    await edit.getByRole('button', exact(word('Edit', 'Editar'))).click();

    await expect(expenseMerchant(page)).toContainText(first);

    const adding = await picker(page, next);

    await capture(page, '07-elegir');

    await adding.getByRole('button', { name: new RegExp(next) }).press('Enter');

    await form.getByRole('button', exact(word('Save changes', 'Guardar cambios'))).click();

    await expect(page).toHaveURL(/\/personal\/movements\/detail#/);

    await personalExpense(page, first);

    await expect(expenseMerchant(page)).toContainText(word(`Is this from ${first}?`, `¿Es de ${first}?`));

    await expenseMerchant(page)
      .getByRole('button', exact(word('Not now', 'Ahora no')))
      .click();

    await savePersonal(page, form);

    await enterSpace(page, 'personal');

    await openDirectory(page, 'personal');

    await selectCurrency(page, 'USD');

    await expect(merchantRow(page, next)).toContainText(word('0 purchases', '0 compras'));

    await selectCurrency(page, 'MXN');

    await expect(merchantRow(page, next)).toContainText(word('1 purchase', '1 compra'));

    await seedMerchantCapture(page, 'personal');

    await merchantRow(page, next).click();

    await archive(page, next);

    await directory(page).getByRole('link', exact(merchants)).click();

    await expect(merchantRow(page, next)).toContainText(word('Archived', 'Archivado'));

    await stepCapturePeriod(page, 'previous');

    await capture(page, '03-lista');

    await capture(page, '03-lista', 320);

    await capture(page, '03-lista', 1280);

    await capture(page, '03-lista', 390, 'dark');

    await merchantRow(page, next).click();

    await expect(directory(page).getByText('Café molido', { exact: true })).toBeVisible();

    await capture(page, '04-detalle');

    await capture(page, '04-detalle', 1280);

    await capture(page, '04-detalle', 390, 'dark');

    await stepCapturePeriod(page, 'next');

    await directory(page)
      .locator('summary')
      .filter({ hasText: word('Merge merchants', 'Unir comercios') })
      .click();

    await page.getByLabel(word('Keep this merchant', 'Conservar este comercio')).selectOption({ label: first });

    await page.getByRole('button', exact(word('Review merge', 'Revisar unión'))).click();

    const confirmation = page.getByRole('dialog', exact(word(`Merge into ${first}?`, `¿Unir con ${first}?`)));

    await expect(confirmation).toBeVisible();

    await capture(page, '12-unir');

    await confirmation.getByRole('button', exact(word('Merge merchants', 'Unir comercios'))).click();

    await expect(directory(page).getByRole('heading', exact(first))).toBeVisible();

    await enterSpace(page, 'personal');

    await page.context().setOffline(true);

    try {
      await openDirectory(page, 'personal');

      await expect(merchantRow(page, first)).toContainText(word('1 purchase', '1 compra'));
    } finally {
      await page.context().setOffline(false);
    }
  });

  test('opens and maintains Household merchants', { tag: ['@household', '@personal'] }, async ({ page }) => {
    await householdSetup(page);

    await openDirectory(page, 'household', '02-menu-hogar');

    const save = page.getByRole('button', exact(word('Save transaction', 'Guardar movimiento')));

    await householdExpense(page, first);

    await saveHousehold(page, save);

    await enterSpace(page, 'household');

    await openDirectory(page, 'household');

    await addMerchant(page, first, 'Compra familiar');

    await householdExpense(page, 'Compra familiar');

    await expect(expenseMerchant(page)).toContainText(word(`Is this from ${first}?`, `¿Es de ${first}?`));

    await capture(page, '09-sugerencia', 390, 'light', expenseMerchant(page).getByRole('region'));

    const pickFirst = await picker(page, 'Compra familiar', true);

    await pickFirst.getByRole('button', exact(first)).press('Enter');

    await saveHousehold(page, save);

    const expense = page.getByRole('link', { name: /^Compra familiar/ });

    await expense.click();

    const editOptions = await openMoreOptions(page);

    await editOptions.getByRole('link', exact(word('Edit', 'Editar'))).click();

    await expect(expenseMerchant(page)).toContainText(first);

    const remove = await picker(page, first);

    await remove.getByRole('button', exact(word('Remove merchant', 'Quitar comercio'))).click();

    await saveHousehold(page, save);

    await enterSpace(page, 'household');

    await openDirectory(page, 'household');

    await seedMerchantCapture(page, 'household');

    await reviewUnlinked(page, first, word('2 purchases', '2 compras'));

    await directory(page).getByRole('link', exact(merchants)).click();

    await expect(merchantRow(page, first)).toContainText(word('2 purchases', '2 compras'));

    await stepCapturePeriod(page, 'previous');

    await capture(page, '14-comercios-hogar');

    await stepCapturePeriod(page, 'next');

    await page.context().setOffline(true);

    try {
      await expect(directory(page)).toBeHidden();
    } finally {
      await page.context().setOffline(false);
    }

    await enterSpace(page, 'household', true);

    await openDirectory(page, 'household');

    await expect(merchantRow(page, first)).toContainText(word('2 purchases', '2 compras'));
  });
} else {
  test('hides Personal merchants when writes are disabled', { tag: '@personal' }, async ({ page }) => {
    await personalSetup(page);

    await enterSpace(page, 'personal');

    await expectDirectoryHidden(page, 'personal');

    await personalExpense(page, copyNote);

    await expect(expenseMerchant(page)).toHaveCount(0);
  });

  test('hides Household merchants when writes are disabled', { tag: ['@household', '@personal'] }, async ({ page }) => {
    await householdSetup(page);

    await expectDirectoryHidden(page, 'household');

    await householdExpense(page, unlinked);

    await expect(expenseMerchant(page)).toHaveCount(0);
  });
}

async function linkCopySource(editor: Locator) {
  await editor
    .locator('app-expense-merchant')
    .getByRole('button', { name: /^Merchant/ })
    .click();

  const dialog = editor.page().getByRole('dialog', exact('Choose a merchant'));

  await dialog.getByLabel('Search merchants', { exact: true }).fill('Tienda Lucero');

  await dialog.getByRole('button', { name: /Tienda Lucero/ }).click();
}

async function prepareCopy(page: Page) {
  const account = await personalSetup(page);

  await seedLedgerMovement(
    page,
    'Efectivo de prueba',
    {
      kind: 'expense',
      note: copyNote,
      amountMinor: '4250',
      date: localCalendarDate(),
    },
    merchantWritesEnabled ? linkCopySource : undefined,
  );

  await householdHome(page);

  await createHousehold(page);

  if (locale === 'es') {
    await enterSpace(page, 'household', true);
  }

  if (merchantWritesEnabled) {
    await openDirectory(page, 'household');

    await addMerchant(page, first);
  }

  return account;
}

async function openCopy(page: Page) {
  await page.getByRole('button', exact(word('Share with household', 'Compartir con el hogar'))).click();

  const shareAs = page.getByRole('combobox', exact(word('Share as', 'Compartir como')));
  const key = page.getByLabel(word('Your PIN', 'Tu PIN'), { exact: true }).and(page.locator('input:enabled'));

  await expect(shareAs.or(key).filter({ visible: true })).toBeVisible();

  const needsPin = await key.isVisible();

  if (needsPin) {
    await key.fill(pin);
  }

  await expect(shareAs).toBeVisible();
}

test.describe('copying a Personal expense', () => {
  let context: BrowserContext;
  let page: Page;
  let account: string;

  test.beforeAll(async ({ browser, baseURL }) => {
    const created = await browser.newContext({
      baseURL,
      extraHTTPHeaders: authClientHeaders(),
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });

    context = created;

    const copyPage = await created.newPage();

    page = copyPage;

    const copyAccount = await prepareCopy(page);

    account = copyAccount;
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test.describe('with a fresh request window', () => {
    test.beforeAll(async () => {
      await waitForRequestWindow(28, account);

      await enterSpace(page, 'personal');

      await navigateWithinVault(page, url('personal/movements'));

      await page.getByRole('link', { name: new RegExp(copyNote) }).click();
    });

    if (merchantWritesEnabled) {
      test(
        'copies an expense with an explicit choice from Household merchants',
        { tag: ['@household', '@personal'] },
        async () => {
          await openCopy(page);

          const choice = page.getByRole('combobox', exact(word('Household merchant', 'Comercio del Hogar')));
          const submit = page.getByRole('button', exact(word('Share this expense', 'Compartir este gasto')));

          await expect(choice).toHaveValue('');

          await expect(choice.getByRole('option', exact('Tienda Lucero'))).toHaveCount(0);

          await expect(
            page.getByText(
              word(
                'Merchant identification stays in Personal.',
                'La identificación del comercio se queda en Personal.',
              ),
              { exact: true },
            ),
          ).toBeVisible();

          await expect(submit).toBeDisabled();

          await choice.selectOption('new');

          const name = page.getByRole('textbox', exact(word('Merchant name', 'Nombre del comercio')));

          await expect(name).toHaveValue('');

          await expect(submit).toBeDisabled();

          await choice.selectOption({ label: first });

          await capture(page, '13-compartir', 390, 'light', choice);

          await expect(submit).toBeEnabled();

          await submit.click();

          await page.waitForURL(/\/personal\/movements\/detail#/);

          await enterSpace(page, 'household');

          await openDirectory(page, 'household');

          await expect(merchantRow(page, first)).toContainText(word('1 purchase', '1 compra'));
        },
      );
    } else {
      test(
        'copies an expense without merchant controls when writes are disabled',
        { tag: ['@household', '@personal'] },
        async () => {
          await openCopy(page);

          const choice = page.getByRole('combobox', exact(word('Household merchant', 'Comercio del Hogar')));
          const submit = page.getByRole('button', exact(word('Share this expense', 'Compartir este gasto')));

          await expect(choice).toHaveCount(0);

          await expect(submit).toBeEnabled();

          await submit.click();

          await page.waitForURL(/\/personal\/movements\/detail#/);
        },
      );
    }
  });
});
