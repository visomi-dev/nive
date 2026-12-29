import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { localCalendarDate } from '@nive/finance';
import type { Locator, Page } from '@playwright/test';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold, householdHome, householdPin, householdSync } from './support/household';
import { createLedgerAccount, personalTopic, setupPersonalVault, vaultSync } from './support/ledger';

test.use({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', actionTimeout: 25_000 });

const accountName = 'Efectivo de prueba';
const pin = '048261';

async function capture(page: Page, scene: string, anchor: Locator) {
  const shots = process.env['EXPENSE_ITEM_SHOTS'];

  if (!shots) {
    return;
  }

  for (const [width, height, scheme] of [
    [390, 844, 'light'],
    [390, 844, 'dark'],
    [320, 700, 'light'],
    [1366, 768, 'light'],
    [1920, 1080, 'light'],
  ] as const) {
    await page.setViewportSize({ width, height });

    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });

    await expect(page.locator(scheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.evaluate(() => document.fonts.ready);

    await anchor.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));

    const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

    expect(scrollWidth).toBeLessThanOrEqual(width);

    await page.screenshot({
      path: join(shots, `${scene}-es-${width}x${height}-${scheme}.png`),
      animations: 'disabled',
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light' });
}

function syntheticInvoice() {
  return Buffer.from(`<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0"
    TipoDeComprobante="I" MetodoPago="PUE" Moneda="MXN" Total="15.00" Fecha="${localCalendarDate()}T08:00:00">
    <c:Emisor Rfc="ZZZ010101Z90"/><c:Receptor Rfc="QQQ010101Q90"/>
    <c:Conceptos>
      <c:Concepto Descripcion="Frijol de prueba" Cantidad="2" Importe="10.00"/>
      <c:Concepto Descripcion="Jabón de prueba" Cantidad="1" Importe="3.00"/>
    </c:Conceptos>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
      UUID="${crypto.randomUUID()}"/></c:Complemento>
  </c:Comprobante>`);
}

async function unlockSpanish(page: Page, heading: Locator, code = pin) {
  const unlock = page.getByLabel('Tu PIN', { exact: true });

  await expect(unlock.or(heading).first()).toBeVisible(householdSync);

  const locked = await unlock.isVisible();

  if (locked) {
    await unlock.fill(code);
  }

  await expect(heading).toBeVisible(householdSync);
}

test(
  'imports expense items, counts one in a second category and suggests its saved Household price',
  {
    tag: ['@personal-import', '@personal', '@household'],
  },
  async ({ page }, info) => {
    test.setTimeout(300_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await createLedgerAccount(page, accountName);

    await personalTopic(page, 'budget');

    const budget = page.locator('app-personal-budgets');

    for (const category of ['Despensa', 'Limpieza']) {
      await budget.getByRole('link', { name: 'Create budget', exact: true }).click();

      await budget.getByLabel('Budget account', { exact: true }).selectOption({ label: `${accountName} (MXN)` });

      await budget.getByLabel('Budget category', { exact: true }).fill(category);

      await budget.getByLabel('Planned amount', { exact: true }).fill('50');

      await budget.getByRole('button', { name: 'Save budget', exact: true }).click();

      await expect(budget.getByRole('status')).toHaveText('Budget saved.');

      await personalTopic(page, 'budget');
    }

    await householdHome(page);

    await createHousehold(page);

    await waitForRequestWindow(20);

    await page.goto('/app/es/personal/movements/add/import');

    const importer = page.locator('app-local-import');
    const input = importer.getByLabel('Archivo local', { exact: true });

    await unlockSpanish(page, input);

    const file = info.outputPath('factura-de-prueba.xml');

    await mkdir(info.outputDir, { recursive: true });

    await writeFile(file, syntheticInvoice());

    await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados', householdSync);

    await input.setInputFiles(file);

    await importer.getByLabel('Tu RFC', { exact: true }).fill('QQQ010101Q90');

    await importer.getByRole('button', { name: 'Guardar RFC', exact: true }).click();

    const review = importer.locator('app-import-review');
    const count = review.getByText('Artículos en la factura · 2', { exact: true });
    const destination = review.getByRole('combobox', { name: 'Cuenta', exact: true });

    await expect(count).toBeVisible();

    await destination.selectOption({ label: `${accountName} (MXN)` });

    await expect(destination).toHaveValue(/^[a-f0-9-]{36}$/);

    await review.getByRole('radio', { name: 'Confirmar pago y agregar movimiento', exact: true }).check();

    await capture(page, 'import-review', count);

    await review.getByRole('button', { name: 'Revisar valores exactos', exact: true }).click();

    await review.getByRole('button', { name: 'Aprobar y guardar importación', exact: true }).click();

    const movements = page.getByRole('link', { name: 'Ver movimientos', exact: true });

    await expect(movements).toBeVisible(householdSync);

    await movements.click();

    await page.getByRole('link', { name: /Frijol de prueba/ }).click();

    const detail = page.locator('app-expense-items-detail');

    await expect(detail.getByText(/Jabón de prueba/)).toBeVisible();

    await capture(page, 'expense-items', detail.getByRole('heading'));

    await capture(page, 'not-itemized', detail.getByText('Sin desglosar', { exact: true }));

    await page.getByRole('button', { name: 'Editar', exact: true }).click();

    const editor = page.locator('app-expense-items-editor');
    const categories = editor.getByLabel('Categoría (opcional)', { exact: true });

    await categories.nth(1).fill('Limpieza');

    await page.getByLabel('Categoría', { exact: true }).fill('Despensa');

    await capture(page, 'edit-items', categories.nth(1));

    await page.getByRole('button', { name: 'Guardar cambios', exact: true }).click();

    await expect(detail.getByText(/Jabón de prueba.*Limpieza/)).toBeVisible(householdSync);

    const movementDetail = page.url();

    await page.goto('/app/es/personal/budget');

    await unlockSpanish(page, budget.getByRole('heading', { name: 'Presupuesto', exact: true }));

    const cleaning = budget.getByRole('link', { name: /Limpieza/ });

    await expect(cleaning).toContainText(/\$3 de \$50/);

    await capture(page, 'budget-item-category', cleaning);

    await waitForRequestWindow(20);

    await page.goto(movementDetail);

    await unlockSpanish(page, detail.getByRole('heading'));

    await page.getByRole('button', { name: 'Compartir con el hogar', exact: true }).click();

    const copy = page.locator('app-household-copy-form');

    await unlockSpanish(page, copy.getByRole('heading'), householdPin);

    await copy.getByRole('button', { name: 'Compartir este gasto', exact: true }).click();

    await expect(page).toHaveURL(movementDetail, householdSync);

    await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados', householdSync);

    await waitForRequestWindow();

    await page.goto('/app/es/household/purchases');

    await unlockSpanish(page, page.getByRole('heading', { name: 'Compras', exact: true }), householdPin);

    await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados', householdSync);

    await waitForRequestWindow(25);

    await page.getByRole('button', { name: 'Planear compra', exact: true }).click();

    await page.getByLabel('Nombre de la compra', { exact: true }).fill('Mercado de prueba');

    await page.getByRole('button', { name: 'Guardar compra', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Mercado de prueba', exact: true })).toBeVisible(householdSync);

    await page.getByRole('button', { name: 'Agregar artículo', exact: true }).click();

    await page.locator('#household-purchase-item-name').fill('Frijol de prueba');

    const use = page.getByRole('button', { name: 'Usar último precio', exact: true });
    const price = page.locator('#household-purchase-price');

    await expect(page.getByText(/Último precio.*\$5/)).toBeVisible();

    await expect(price).toHaveValue('');

    await capture(page, 'planned-price-suggestion', use);

    await use.click();

    await expect(price).toHaveValue('5.00');
  },
);
