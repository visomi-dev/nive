import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { formatMoney, localCalendarDate } from '@nive/finance';
import type { Locator, Page } from '@playwright/test';

import { expect, signup, test, waitForRequestWindow } from './support/fixtures';
import { createHousehold, householdHome, householdPin, householdSync } from './support/household';
import { createLedgerAccount, navigateWithinVault, setupPersonalVault, vaultSync } from './support/ledger';

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  reducedMotion: 'reduce',
  actionTimeout: 25_000,
});

const account = 'Efectivo de prueba';
const usual = [
  ['Crema', '1', 4000],
  ['Café', '1', 8000],
  ['Carne de res', '1', 47500],
] as const;
const changed = [
  ['Helado', '1', 12000],
  ['Crema', '5', 20000],
  ['Café', '1', 12500],
] as const;

function invoice(date: string, items: typeof usual | typeof changed) {
  const total = formatMoney(String(items.reduce((sum, item) => sum + item[2], 0)), 'MXN');
  const concepts = items
    .map(
      ([name, quantity, amount]) =>
        `<c:Concepto Descripcion="${name}" Cantidad="${quantity}" Importe="${formatMoney(String(amount), 'MXN')}"/>`,
    )
    .join('');

  return `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0"
    TipoDeComprobante="I" MetodoPago="PUE" Moneda="MXN" Total="${total}" Fecha="${date}T08:00:00">
    <c:Emisor Rfc="ZZZ010101Z90"/><c:Receptor Rfc="QQQ010101Q90"/>
    <c:Conceptos>${concepts}</c:Conceptos>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
      UUID="${crypto.randomUUID()}"/></c:Complemento>
  </c:Comprobante>`;
}

async function importReceipts(page: Page, dates: string[]) {
  const info = test.info();
  const files = dates.map((date) => info.outputPath(`receipt-${date}.xml`));

  await mkdir(info.outputDir, { recursive: true });

  await Promise.all(
    files.map((path, i) => writeFile(path, invoice(dates[i], i === dates.length - 1 ? changed : usual))),
  );

  await navigateWithinVault(page, '/app/en/personal/movements/add/import');

  const importer = page.locator('app-local-import');
  const review = importer.locator('app-import-review');

  await importer.getByLabel('Local file', { exact: true }).setInputFiles(files);

  await importer.getByLabel('Your RFC', { exact: true }).fill('QQQ010101Q90');

  await importer.getByRole('button', { name: 'Save RFC', exact: true }).click();

  for (const [i] of files.entries()) {
    const step = review.locator('app-import-account:visible');

    await expect(review.getByText(`Invoice ${i + 1} of ${files.length}`, { exact: true })).toBeVisible();

    await step.getByRole('combobox', { name: 'Account', exact: true }).selectOption({ label: `${account} (MXN)` });

    await step.getByRole('radio', { name: /^Add as a new expense/ }).check();

    await review
      .getByRole('button', { name: i === files.length - 1 ? 'Review all' : 'Next invoice', exact: true })
      .click();
  }

  await review.getByRole('button', { name: 'Save import', exact: true }).click();

  await page.getByRole('link', { name: 'View movements', exact: true }).click();

  await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
}

async function detailUrl(link: Locator) {
  await expect(link).toHaveAttribute('href', /\/detail#[^#]+$/u);

  const url = await link.getAttribute('href');

  return url!;
}

function spanishUrl(url: string) {
  return url.replace('/app/en/', '/app/es/');
}

async function unlockSpanishComparison(page: Page) {
  // The field is disabled while the vault opens, and may go away without asking for the PIN.
  const pin = page.getByLabel('Tu PIN', { exact: true }).and(page.locator('input:enabled'));
  const heading = page.getByRole('heading', { name: '¿Qué cambió en esta compra?', exact: true });

  await expect(pin.or(heading).first()).toBeVisible(householdSync);

  const needsPin = await pin.isVisible();

  if (needsPin) {
    await pin.fill(householdPin);
  }
}

async function checkEnglish(page: Page, url: string) {
  await navigateWithinVault(page, url);

  const detail = page.locator('app-expense-items-detail');

  await expect(detail.getByRole('heading', { name: 'What changed in this shop?', exact: true })).toBeVisible();

  await expect(detail.getByText('$150 less than usual.', { exact: true })).toBeVisible();

  await expect(detail.locator('summary')).toHaveText('See by category');
}

async function capture(page: Page, scene: string, anchor?: Locator) {
  const directory = process.env['SHOPPING_COMPARISON_CAPTURES'];

  if (!directory || test.info().project.name !== 'auth-chromium') {
    return;
  }

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });

    await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.evaluate(() => document.fonts.ready);

    if (anchor) {
      await anchor.evaluate((element) => element.scrollIntoView({ block: 'start', behavior: 'instant' }));
    } else {
      await page.locator('main[data-slot="page-scroll"]').evaluate((main) => main.scrollTo(0, 0));

      await page.evaluate(() => window.scrollTo(0, 0));
    }

    await page.screenshot({ path: join(directory, `${scene}-es-390-${colorScheme}.png`), scale: 'device' });
  }

  await page.emulateMedia({ colorScheme: 'light' });
}

async function expectViewportFits(page: Page) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth);

  expect(width).toBeLessThanOrEqual(320);

  const scrollAreas = page.locator('main[data-slot="page-scroll"], dialog[open]');

  await expect
    .poll(() => scrollAreas.evaluateAll((areas) => Math.max(...areas.map((el) => el.scrollWidth - el.clientWidth))))
    .toBeLessThanOrEqual(1);
}

async function checkSpanish(page: Page, space: 'personal' | 'household', original: string, earlier: string) {
  const detail = page.locator('app-expense-items-detail');
  const heading = detail.getByRole('heading', { name: '¿Qué cambió en esta compra?', exact: true });
  const baseline = detail.getByText('$150 menos de lo normal.', { exact: true });
  const disclosure = detail.locator('details');
  const summary = disclosure.locator('summary');

  await expect(heading).toBeVisible();

  await expect(baseline).toBeVisible();

  await expect(detail.getByText('Subió de precio.', { exact: true })).toBeVisible();

  await expect(detail.getByText('Es la primera vez que lo compras.', { exact: true })).toBeVisible();

  await expect(summary).toHaveText('Ver por categoría');

  await expect(disclosure).toHaveJSProperty('open', false);

  await capture(page, `${space}-comparison`);

  await page.setViewportSize({ width: 320, height: 844 });

  await summary.focus();

  await summary.press('Enter');

  await expect(detail.getByText('Monto comparado', { exact: true })).toBeVisible();

  await expectViewportFits(page);

  await page.setViewportSize({ width: 390, height: 844 });

  await capture(page, `${space}-open`, summary);

  const adjust = detail.getByRole('button', { name: 'Ajustar Carne de res', exact: true });
  const sheet = page.getByRole('dialog', { name: 'Ajustar Carne de res', exact: true });

  await adjust.focus();

  await adjust.press('Enter');

  await expect(sheet.getByRole('heading')).toBeFocused();

  await expect(sheet).toHaveAccessibleDescription('Este ajuste solo aplica mientras esta compra esté abierta.');

  await page.setViewportSize({ width: 320, height: 844 });

  await expectViewportFits(page);

  await page.keyboard.press('Escape');

  await expect(adjust).toBeFocused();

  await adjust.press('Enter');

  const history = sheet.getByRole('radio', { name: 'Según mis compras anteriores', exact: true });
  const monthly = sheet.getByRole('radio', { name: 'Cada mes', exact: true });

  await history.focus();

  await history.press('ArrowRight');

  await sheet.getByRole('radio', { name: 'Cada 2 semanas', exact: true }).press('ArrowRight');

  await expect(monthly).toBeChecked();

  await page.setViewportSize({ width: 390, height: 844 });

  await capture(page, `${space}-frequency-sheet`);

  await sheet.getByRole('button', { name: 'Aplicar ajuste', exact: true }).press('Enter');

  await expect(sheet).toBeHidden();

  await expect(adjust).toBeFocused();

  await expect(detail.getByText('$325 más de lo normal.', { exact: true })).toBeVisible();

  await capture(page, `${space}-frequency-effect`);

  await navigateWithinVault(page, earlier);

  await expect(
    detail.getByText('Aún faltan compras anteriores para poder comparar esta.', { exact: true }),
  ).toBeVisible();

  await expect(detail.locator('summary')).toHaveCount(0);

  await capture(page, `${space}-little-history`);

  await navigateWithinVault(page, original);

  await expect(baseline).toBeVisible();

  await expect(disclosure).toHaveJSProperty('open', false);

  await summary.press('Enter');

  await detail.getByRole('button', { name: 'Ajustar Helado', exact: true }).click();

  const iceCreamSheet = page.getByRole('dialog', { name: 'Ajustar Helado', exact: true });

  await iceCreamSheet.getByRole('checkbox', { name: /Esta vez fue una compra puntual/ }).check();

  await iceCreamSheet.getByRole('button', { name: 'Aplicar ajuste', exact: true }).click();

  await expect(detail.getByText('Monto sin comparar', { exact: true }).locator('..')).toContainText('$120');
}

test(
  'compares an itemized purchase in Personal and Household with temporary adjustments',
  { tag: ['@personal', '@personal-import', '@household'] },
  async ({ page }) => {
    test.setTimeout(600_000);

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', householdPin);

    await createLedgerAccount(page, account);

    await householdHome(page);

    await createHousehold(page, { name: 'Hogar de prueba', owner: 'Ana de prueba' });

    await waitForRequestWindow(22);

    const month = localCalendarDate().slice(0, 7);
    const dates = ['01', '03', '05', '07'].map((day) => `${month}-${day}`);

    await importReceipts(page, dates);

    const personal = await Promise.all(
      dates.map((date) =>
        detailUrl(page.locator(`[aria-labelledby="personal-movement-day-${date}"]`).getByRole('link')),
      ),
    );

    await checkEnglish(page, personal[3]);

    for (const receipt of personal) {
      await waitForRequestWindow(24);

      await navigateWithinVault(page, receipt);

      await page.getByRole('button', { name: 'Share with household', exact: true }).click();

      await page.getByRole('button', { name: 'Share this expense', exact: true }).click();

      await expect(page).toHaveURL(new URL(receipt, page.url()).href, householdSync);

      await expect(vaultSync(page)).toHaveText('Your data is synced', householdSync);
    }

    await navigateWithinVault(page, '/app/en/household/expenses');

    const householdReceipt = (date: string) =>
      detailUrl(page.locator(`[aria-labelledby="household-day-${date}"]`).getByRole('link'));
    const householdCurrent = await householdReceipt(dates[3]);
    const householdFirst = await householdReceipt(dates[0]);

    await checkEnglish(page, householdCurrent);

    const currentPersonal = spanishUrl(personal[3]);

    await waitForRequestWindow(24);

    await page.goto(currentPersonal);

    await unlockSpanishComparison(page);

    await checkSpanish(page, 'personal', currentPersonal, spanishUrl(personal[0]));

    const currentHousehold = spanishUrl(householdCurrent);

    await waitForRequestWindow(18);

    await navigateWithinVault(page, currentHousehold);

    await unlockSpanishComparison(page);

    await checkSpanish(page, 'household', currentHousehold, spanishUrl(householdFirst));
  },
);
