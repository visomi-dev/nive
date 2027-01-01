import { join } from 'node:path';

import type { Locator, Page } from '@playwright/test';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold, householdHome, householdPin } from './support/household';
import { createLedgerAccount, setupPersonalVault } from './support/ledger';
import { openOverviewShortcuts } from './support/more-options';

test.use({
  deviceScaleFactor: 2,
  hasTouch: true,
  viewport: { width: 390, height: 844 },
  reducedMotion: 'reduce',
  timezoneId: 'UTC',
});

const supermarketItems = [
  ['Manzanas', '48'],
  ['Limones', '26'],
  ['Jitomates', '32'],
  ['Pechuga de pollo', '115'],
  ['Salmón', '168'],
  ['Leche entera', '29'],
  ['Huevos', '64'],
  ['Bolillos', '18'],
  ['Arroz', '31'],
  ['Verduras congeladas', '59'],
  ['Café molido', '98'],
  ['Jabón de trastes', '43'],
] as const;

async function captureShoppingCategories(
  page: Page,
  filename: string,
  width: 320 | 390 | 1280,
  colorScheme: 'light' | 'dark' = 'light',
  focus?: Locator,
) {
  const directory = process.env['SHOPPING_CATEGORY_CAPTURES'];

  const heights = { 320: 700, 390: 844, 1280: 900 };

  await page.setViewportSize({ width, height: heights[width] });

  await page.emulateMedia({ colorScheme });

  await page.mouse.move(0, 0);

  await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

  const scroll = page.locator('[data-slot="page-scroll"]');

  await scroll.evaluate(async (element) => {
    await document.fonts.ready;

    element.scrollTo(0, 0);
  });

  await focus?.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));

  const documentWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  const overflow = await scroll.evaluate((element) => element.scrollWidth - element.clientWidth);

  expect(documentWidth).toBeLessThanOrEqual(width);
  expect(overflow).toBe(0);

  if (!directory || test.info().project.name !== 'auth-chromium') {
    return;
  }

  const scale = await page.evaluate(() => window.devicePixelRatio);

  expect(scale).toBe(2);

  await page.screenshot({ path: join(directory, `${filename}.png`), animations: 'disabled' });
}

async function addSupermarketItems(scope: Page | Locator, priceLabel: string, saveLabel: string) {
  for (const [index, [name, price]] of supermarketItems.entries()) {
    if (index % 3 === 0) {
      await waitForRequestWindow();
    }

    await scope.getByRole('button', { name: 'Agregar artículo' }).click();

    await scope.getByLabel('Nombre del artículo').fill(name);

    await scope.getByLabel(priceLabel).fill(price);

    await expect(scope.getByRole('combobox', { name: 'Categoría' })).toHaveValue('automatic');

    await scope.getByRole('button', { name: saveLabel }).click();

    await expect(scope.getByRole('button', { name: new RegExp(`^${name}`) })).toBeVisible();
  }

  await waitForRequestWindow();
}

async function checklistPosition(control: Locator) {
  return control.evaluate((element) => {
    const row = element.closest('li, label')!;
    const scroll = element.closest('[data-slot="page-scroll"]')!;
    const { x, y, width, height } = element.getBoundingClientRect();

    return {
      index: [...row.parentElement!.children].indexOf(row),
      bounds: { x, y, width, height },
      scrollTop: scroll.scrollTop,
      windowY: window.scrollY,
    };
  });
}

test.describe('Household supermarket categories', () => {
  test('keeps a checked item in its category', { tag: '@household' }, async ({ page }) => {
    test.setTimeout(300_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await householdHome(page);

    await createHousehold(page);

    await page.goto('/app/es/household');

    await page.getByLabel('Tu PIN', { exact: true }).fill(householdPin);

    const shortcuts = await openOverviewShortcuts(page, 'household');

    await shortcuts.getByRole('link', { name: 'Compras', exact: true }).click();

    await page.getByRole('button', { name: 'Planear una compra' }).click();

    await page.getByLabel('Nombre de la compra').fill('Supermercado de la semana');

    await page.getByRole('button', { name: 'Guardar compra', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Supermercado de la semana' })).toBeVisible();

    await addSupermarketItems(page, 'Precio por unidad (opcional)', 'Guardar artículo');

    const produce = page.getByRole('list', { name: 'Frutas y verduras' });
    const apples = produce.getByRole('button', { name: /^Manzanas/ });

    await expect(produce.getByRole('listitem')).toHaveCount(3);

    await expect(page.getByRole('heading', { name: 'Frutas y verduras' }).locator('..')).toContainText('$106');

    await captureShoppingCategories(page, 'household-390-light', 390);

    await captureShoppingCategories(page, 'household-390-dark', 390, 'dark');

    await captureShoppingCategories(page, 'household-1280', 1280);

    await captureShoppingCategories(page, 'household-320', 320);

    await page.setViewportSize({ width: 390, height: 844 });

    await produce.getByRole('button', { name: 'Editar Manzanas', exact: true }).click();

    const category = page.getByRole('combobox', { name: 'Categoría' });

    await category.selectOption('uncategorized');

    await expect(category).toHaveValue('uncategorized');

    await captureShoppingCategories(page, 'household-category-390-light', 390, 'light', category);

    await captureShoppingCategories(page, 'household-category-390-dark', 390, 'dark', category);

    await page.getByRole('button', { name: 'Guardar artículo' }).click();

    const uncategorized = page.getByRole('list', { name: 'Sin categoría' });

    await expect(uncategorized.getByRole('button', { name: /^Manzanas/ })).toBeVisible();

    await uncategorized.getByRole('button', { name: 'Editar Manzanas', exact: true }).click();

    await expect(category).toHaveValue('uncategorized');

    await category.selectOption('automatic');

    await page.getByRole('button', { name: 'Guardar artículo' }).click();

    await expect(apples).toBeVisible();

    const limes = produce.getByRole('button', { name: /^Limones/ });

    await expect(limes).toHaveAttribute('aria-pressed', 'false');

    await limes.focus();

    await limes.evaluate((element) => element.scrollIntoView({ block: 'start', behavior: 'instant' }));

    const before = await checklistPosition(limes);

    expect(before.index).toBe(1);
    expect(before.scrollTop).toBeGreaterThan(0);

    await limes.press('Space');

    await expect(limes).toHaveAttribute('aria-pressed', 'true');

    await expect(limes).toBeFocused();

    const after = await checklistPosition(limes);

    expect(after).toEqual(before);

    await captureShoppingCategories(page, 'household-ticked-390-light', 390);

    await captureShoppingCategories(page, 'household-ticked-390-dark', 390, 'dark');
  });
});

test.describe('Personal supermarket categories', () => {
  test('keeps selection in place after setting and clearing a category', { tag: '@personal' }, async ({ page }) => {
    test.setTimeout(300_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin');

    await createLedgerAccount(page, 'Efectivo del súper');

    await page.goto('/app/es/personal/shopping');

    await page.getByLabel('Tu PIN', { exact: true }).fill('048261');

    const shopping = page.locator('app-personal-shopping');

    await shopping.getByRole('link', { name: 'Crear lista' }).click();

    await shopping.getByLabel('Nombre de la lista').fill('Súper para la casa');

    await shopping.getByLabel('Cuenta para la compra').selectOption({ label: 'Efectivo del súper (MXN)' });

    await shopping.getByRole('combobox', { name: 'Categoría', exact: true }).fill('Supermercado');

    await shopping.getByRole('button', { name: 'Crear lista' }).click();

    const list = shopping.getByRole('article', { name: 'Súper para la casa' });

    await addSupermarketItems(list, 'Monto estimado (opcional)', 'Guardar cambios');

    const produce = list.getByRole('list', { name: 'Frutas y verduras' });
    const apples = produce.getByRole('button', { name: /^Manzanas/ });

    await expect(produce.getByRole('listitem')).toHaveCount(3);

    await captureShoppingCategories(page, 'personal-390-light', 390);

    await captureShoppingCategories(page, 'personal-390-dark', 390, 'dark');

    await apples.click();

    const category = list.getByRole('combobox', { name: 'Categoría' });

    await category.selectOption('pantry');

    await list.getByRole('button', { name: 'Guardar cambios' }).click();

    await list
      .getByRole('list', { name: 'Despensa' })
      .getByRole('button', { name: /^Manzanas/ })
      .click();

    await expect(category).toHaveValue('pantry');

    await category.selectOption('automatic');

    await list.getByRole('button', { name: 'Guardar cambios' }).click();

    await expect(apples).toBeVisible();

    await list.getByRole('button', { name: 'Registrar compra' }).click();

    const selected = list.getByRole('checkbox', { name: 'Manzanas' });

    await expect(selected).toBeChecked();

    await selected.focus();

    await selected.evaluate((element) => element.scrollIntoView({ block: 'start', behavior: 'instant' }));

    const before = await checklistPosition(selected);

    expect(before.scrollTop).toBeGreaterThan(0);

    await selected.press('Space');

    await expect(selected).not.toBeChecked();

    await expect(selected).toBeFocused();

    const after = await checklistPosition(selected);

    expect(after).toEqual(before);
  });
});
