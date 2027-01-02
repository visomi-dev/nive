import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { localCalendarDate } from '@nive/finance';
import type { Locator, Page } from '@playwright/test';

import { expectUnlinkedCopyMerchant } from './support/merchant-options';
import { openMoreOptions } from './support/more-options';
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

    await expectViewportFits(page, width);

    await page.screenshot({
      path: join(shots, `${scene}-es-${width}x${height}-${scheme}.png`),
      animations: 'disabled',
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });

  await page.emulateMedia({ colorScheme: 'light' });
}

const sampleConcepts = `
  <c:Concepto Descripcion="Frijol de prueba" Cantidad="2" Importe="10.00"/>
  <c:Concepto Descripcion="Jabón de prueba" Cantidad="1" Importe="3.00"/>`;

function syntheticInvoice(concepts = sampleConcepts, total = '15.00') {
  return Buffer.from(`<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0"
    TipoDeComprobante="I" MetodoPago="PUE" Moneda="MXN" Total="${total}" Fecha="${localCalendarDate()}T08:00:00">
    <c:Emisor Rfc="ZZZ010101Z90"/><c:Receptor Rfc="QQQ010101Q90"/>
    <c:Conceptos>${concepts}</c:Conceptos>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
      UUID="${crypto.randomUUID()}"/></c:Complemento>
  </c:Comprobante>`);
}

async function expectTouchTarget(target: Locator) {
  const dimensions = await target.evaluate((element) => {
    const { width, height } = element.getBoundingClientRect();

    return { width, height };
  });

  expect(dimensions.width).toBeGreaterThanOrEqual(44);
  expect(dimensions.height).toBeGreaterThanOrEqual(44);
}

async function expectViewportFits(page: Page, width: number) {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);

  expect(scrollWidth).toBeLessThanOrEqual(width);
}

async function unlockSpanish(page: Page, ready: Locator, code = pin) {
  await page.getByLabel('Tu PIN', { exact: true }).fill(code);

  await expect(ready).toBeVisible(householdSync);
}

test(
  'imports expense items, counts one in a second category and suggests its saved Household price',
  {
    tag: ['@personal-import', '@personal', '@household'],
  },
  async ({ page }, info) => {
    test.setTimeout(360_000);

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
    const count = review.getByText('2 artículos', { exact: true });
    const destination = review.getByRole('combobox', { name: 'Cuenta', exact: true });

    await expect(count).toBeVisible();

    await destination.selectOption({ label: `${accountName} (MXN)` });

    await expect(destination).toHaveValue(/^[a-f0-9-]{36}$/);

    await review.getByRole('radio', { name: /^Agregar como gasto nuevo/ }).check();

    await capture(page, 'import-review', count);

    await review.getByRole('button', { name: 'Revisar', exact: true }).click();

    await expect(
      review.getByText('Actualiza tus asistentes de IA conectados antes de guardar artículos.'),
    ).toBeVisible();

    await review.getByRole('button', { name: 'Guardar importación', exact: true }).click();

    const movements = page.getByRole('link', { name: 'Ver movimientos', exact: true });

    await expect(movements).toBeVisible(householdSync);

    await movements.click();

    await page.getByRole('link', { name: /Frijol de prueba/ }).click();

    const detail = page.locator('app-expense-items-detail');

    await expect(detail.getByText(/Jabón de prueba/)).toBeVisible();

    await capture(page, 'expense-items', detail.getByRole('heading'));

    await capture(page, 'not-itemized', detail.getByText('Sin desglosar', { exact: true }));

    const editOptions = await openMoreOptions(page);

    await editOptions.getByRole('button', { name: 'Editar', exact: true }).click();

    const editor = page.locator('app-expense-items-editor');
    const rows = editor.locator('details details');
    const summaries = rows.locator('summary');
    const names = editor.getByLabel('Nombre del artículo', { exact: true });
    const category = rows.nth(1).getByLabel('Categoría (opcional)', { exact: true });
    const add = editor.getByRole('button', { name: 'Agregar artículo', exact: true });
    const save = page.getByRole('button', { name: 'Guardar cambios', exact: true });

    await expect(summaries).toHaveText([/Frijol de prueba.*×2.*\$10/, /Jabón de prueba.*×1.*\$3/]);

    await expect(names).toHaveCount(0);

    // Reach the row by keyboard: Firefox does not show the focus ring for scripted focus after a click.
    await summaries.first().focus();

    await summaries.first().press('Tab');

    await expect(summaries.nth(1)).toBeFocused();

    await summaries.nth(1).press('Space');

    await expect(rows.nth(1)).toHaveJSProperty('open', true);

    await expect(summaries.nth(1).and(page.locator(':focus-visible'))).not.toHaveCSS(
      'outline-color',
      'rgba(0, 0, 0, 0)',
    );

    await category.fill('Limpieza');

    await add.focus();

    await add.press('Enter');

    const draft = rows.nth(2);
    const draftName = draft.getByLabel('Nombre del artículo', { exact: true });
    const remove = draft.getByRole('button', { name: 'Quitar artículo', exact: true });

    await expect(draftName).toBeFocused();

    await expectTouchTarget(draftName);

    await expectTouchTarget(add);

    await expectTouchTarget(remove);

    await draftName.fill('Artículo incompleto');

    await draft.locator('summary').click();

    await expect(draft).toHaveJSProperty('open', false);

    await save.click();

    const invalid = 'Revisa el nombre, la cantidad y el monto de cada artículo.';
    const rowMessage = draft.locator(':scope > [aria-live="polite"]');

    await expect(rows.nth(1)).toHaveJSProperty('open', true);

    await expect(draft).toHaveJSProperty('open', true);

    await expect(rowMessage).toHaveText(invalid);

    await expect(rowMessage).toBeInViewport();

    await expect(draft.locator('summary')).toBeFocused();

    await expect(draft.locator('summary')).toHaveAccessibleDescription(invalid);

    await remove.focus();

    await remove.press('Enter');

    await expect(rows).toHaveCount(2);

    await expect(summaries.nth(1)).toBeFocused();

    await page.getByLabel('Categoría', { exact: true }).fill('Despensa');

    await capture(page, 'edit-items', summaries.nth(1));

    await save.click();

    await expect(detail.getByText(/Jabón de prueba.*Limpieza/)).toBeVisible(householdSync);

    const movementDetail = page.url();

    await waitForRequestWindow(20);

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
    const share = copy.getByRole('button', { name: 'Compartir este gasto', exact: true });

    await expectUnlinkedCopyMerchant(copy, 'Comercio del Hogar');

    // Both vaults use the same PIN. Wait for the share action after the combined unlock.
    await expect(share).toBeEnabled(householdSync);

    await share.click();

    await expect(page).toHaveURL(movementDetail, householdSync);

    await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados', householdSync);

    await waitForRequestWindow();

    await page.goto('/app/es/household/purchases');

    await unlockSpanish(page, page.getByRole('heading', { name: 'Compras', exact: true }), householdPin);

    await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados', householdSync);

    await waitForRequestWindow(25);

    await page.getByRole('button', { name: 'Planear una compra', exact: true }).click();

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

    await waitForRequestWindow(20);

    await page.goto('/app/es/personal/movements/add/import');

    await unlockSpanish(page, input);

    const longName = 'Avena integral de prueba con manzana, almendras y canela';
    const concepts = Array.from({ length: 40 }, (_, index) => {
      const name = index === 0 ? longName : `Artículo de prueba ${index + 1}`;

      return `<c:Concepto Descripcion="${name}" Cantidad="2" Importe="5.00"/>`;
    }).join('');
    const longFile = info.outputPath('factura-40-articulos.xml');

    await writeFile(longFile, syntheticInvoice(concepts, '200.00'));

    await input.setInputFiles(longFile);

    await expect(review.getByText('40 artículos', { exact: true })).toBeVisible();

    await destination.selectOption({ label: `${accountName} (MXN)` });

    await review.getByRole('radio', { name: /^Agregar como gasto nuevo/ }).check();

    await review.getByRole('button', { name: 'Revisar', exact: true }).click();

    await expect(
      review.getByText('Actualiza tus asistentes de IA conectados antes de guardar artículos.'),
    ).toBeVisible();

    await review.getByRole('button', { name: 'Guardar importación', exact: true }).click();

    await expect(movements).toBeVisible(householdSync);

    await movements.click();

    await page.getByRole('link', { name: new RegExp(longName) }).click();

    const sharedExpenseOptions = await openMoreOptions(page);

    await sharedExpenseOptions.getByRole('button', { name: 'Editar', exact: true }).click();

    await expect(summaries).toHaveCount(40);

    await expect(editor.locator('details details[open]')).toHaveCount(0);

    await expect(names).toHaveCount(0);

    await capture(page, 'edit-long-items', summaries.first());

    await page.setViewportSize({ width: 320, height: 700 });

    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });

      await expect(page.locator(scheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

      await expectTouchTarget(summaries.first());

      await expect(summaries.first()).toContainText(/×2.*\$5/);

      await expectViewportFits(page, 320);

      await editor.locator('summary').first().focus();

      await editor.locator('summary').first().press('Tab');

      await expect(summaries.first()).toBeFocused();

      await summaries.first().press('Enter');

      await expect(names).toHaveCount(1);

      await expect(names.first()).toHaveValue(longName);

      await expect(summaries.first().and(page.locator(':focus-visible'))).not.toHaveCSS(
        'outline-color',
        'rgba(0, 0, 0, 0)',
      );

      await expectViewportFits(page, 320);

      await summaries.first().press('Space');

      await expect(names).toHaveCount(0);
    }
  },
);
