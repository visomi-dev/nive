import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Locator, Page } from '@playwright/test';

import { expect, signup, test } from './support/fixtures';
import { openStatementDetails } from './support/import';
import { personalTopic, setupPersonalVault, vaultSync } from './support/ledger';

const pin = '048261';
const funding = 'Cuenta de nómina';
const debt = 'Tarjeta Horizonte';
const paymentNote = 'Pago de tarjeta';
const payments = [
  { date: '2020-03-18', year: '2020', amount: '72.50' },
  { date: '2021-03-18', year: '2021', amount: '35.25' },
];

test.use({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  hasTouch: true,
  reducedMotion: 'reduce',
  actionTimeout: 20_000,
});

async function capture(page: Page, scene: string, anchor: Locator, scrollOffset = 0) {
  const directory = process.env['DEBT_PAYMENT_SHOTS'];

  if (!directory) {
    return;
  }

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });

    await expect(page.locator(colorScheme === 'dark' ? 'app-root.dark' : 'app-root:not(.dark)')).toHaveCount(1);

    await page.evaluate(() => document.fonts.ready);

    await anchor.evaluate((element, offset) => {
      element.scrollIntoView({ block: 'center', behavior: 'instant' });

      for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (parent.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(parent).overflowY)) {
          parent.scrollBy({ top: offset, behavior: 'instant' });

          return;
        }
      }

      window.scrollBy({ top: offset, behavior: 'instant' });
    }, scrollOffset);

    await page.screenshot({ path: join(directory, `${scene}-es-${colorScheme}.png`), animations: 'disabled' });
  }

  await page.emulateMedia({ colorScheme: 'light' });
}

async function shownMoney(line: Locator) {
  const text = await line.innerText();

  return text.match(/\$[\d,.]+/)?.[0].replace(/\.00$/, '') ?? '';
}

async function addAccounts(page: Page) {
  await page.getByRole('link', { name: 'Add account', exact: true }).click();

  await page.getByLabel('Account name', { exact: true }).fill(funding);

  await page.locator('#personal-account-opening').fill('4200');

  await page.getByRole('button', { name: 'Add account', exact: true }).click();

  await expect(page.locator('app-personal-accounts').getByRole('status')).toHaveText('Account added.');

  await personalTopic(page, 'debts');

  await page.getByRole('link', { name: 'Add debt', exact: true }).click();

  await page.getByLabel('Account name', { exact: true }).fill(debt);

  await page.getByLabel('Account type', { exact: true }).selectOption('credit_card');

  await page.getByLabel('How much do you owe?', { exact: true }).fill('1850');

  await page.getByLabel('Annual rate (%)', { exact: true }).fill('18');

  await page.getByLabel('Minimum monthly payment', { exact: true }).fill('95');

  await page.getByLabel('Payment day of month', { exact: true }).fill('15');

  await page.getByLabel('Statement cut day of month', { exact: true }).fill('6');

  await page.getByRole('button', { name: 'Add account', exact: true }).click();

  await page.getByRole('dialog').getByRole('button', { name: 'Add account', exact: true }).click();

  await expect(page.locator('app-personal-accounts').getByRole('status')).toHaveText('Account added.');

  await expect(vaultSync(page)).toHaveText('Your data is synced');
}

test(
  'imports a dated debt payment and keeps both balances through reload',
  { tag: '@personal-import' },
  async ({ page }, info) => {
    test.slow();

    await page.addInitScript(() => Object.defineProperty(navigator, 'credentials', { value: undefined }));

    await signup(page);

    await page.goto('/app/en/personal');

    await setupPersonalVault(page, 'pin', pin);

    await addAccounts(page);

    await page.goto('/app/es/personal');

    await page.getByLabel('Tu PIN', { exact: true }).fill(pin);

    const overview = page.locator('app-personal-index');
    const balanceFor = (name: string) =>
      overview.locator('[app-overview-accounts]').getByRole('link', { name: new RegExp(name) });
    const expectBalances = async () => {
      await expect(balanceFor(funding)).toContainText(/4,200/);

      await expect(balanceFor(debt)).toContainText(/1,850/);
    };

    await expectBalances();

    await overview.getByRole('link', { name: 'Agregar movimiento', exact: true }).click();

    await page.getByRole('link', { name: 'Importar estado de cuenta', exact: true }).click();

    const importer = page.locator('app-local-import');

    const statement = info.outputPath('estado-de-cuenta.csv');

    await mkdir(info.outputDir, { recursive: true });

    await writeFile(
      statement,
      [
        'date,amount,currency,note',
        ...payments.map(({ date, amount }) => `${date},-${amount},MXN,${paymentNote}`),
        '',
      ].join('\n'),
    );

    await importer.getByLabel('Archivo local', { exact: true }).setInputFiles(statement);

    await expect(importer.getByText('estado-de-cuenta.csv', { exact: true })).toBeVisible();

    await importer.getByRole('button', { name: 'Revisar filas asignadas' }).click();

    const review = importer.locator('app-import-review');
    const optionText = 'Estos pagos ya están en mi saldo de hoy';
    const checkbox = review.getByRole('checkbox', { name: optionText });

    await expect(checkbox).toHaveCount(0);

    await review.getByRole('combobox', { name: 'Cuenta', exact: true }).selectOption({ label: `${funding} (MXN)` });

    const statementRows = review.getByRole('group', { name: /^CSV ·/ });

    await expect(statementRows).toHaveCount(payments.length);

    await openStatementDetails(review, /^Cambiar datos$/);

    for (let index = 0; index < payments.length; index++) {
      const row = statementRows.nth(index);

      await row.getByRole('combobox', { name: 'Tipo de movimiento', exact: true }).selectOption('transfer');

      await row.getByRole('combobox', { name: 'Cargo o abono', exact: true }).selectOption('debit');

      await row.getByRole('combobox', { name: 'Otra cuenta', exact: true }).selectOption({ label: `${debt} (MXN)` });
    }

    await expect(checkbox).toHaveCount(0);

    await review.getByRole('button', { name: 'Revisar todo', exact: true }).click();

    await expect(review.getByRole('heading', { name: 'Revisa antes de guardar', level: 1 })).toBeVisible();

    await expect(checkbox).toHaveCount(1);

    await expect(review.getByRole('link', { name: 'Importar', exact: true })).toHaveCSS(
      'position',
      /^(static|relative)$/,
    );

    await expect(checkbox).not.toBeChecked();

    await expect(checkbox).toHaveAccessibleDescription('Se guardan en tu historial y tus saldos de hoy no cambian.');

    const label = review.locator('label').filter({ hasText: optionText });
    const labelBounds = await label.boundingBox();

    expect(labelBounds?.height).toBeGreaterThanOrEqual(44);

    await capture(page, '01-option-unchecked', label, -76);

    await checkbox.focus();

    await page.keyboard.press('Space');

    await expect(checkbox).toBeChecked();

    const impact = review
      .locator('section')
      .filter({ has: page.getByRole('checkbox', { name: optionText }) })
      .last();

    const fundingBalance = impact.getByText('Sigues teniendo $4,200.00', { exact: true });
    const debtBalance = impact.getByText('Sigues debiendo $1,850.00', { exact: true });
    const openingExplanation = impact.getByText('Nive ajusta el saldo con el que empezó cada cuenta.', { exact: true });

    await expect(fundingBalance).toHaveCount(1);

    await expect(debtBalance).toHaveCount(1);

    await expect(impact.getByText('2 pagos · $107.75', { exact: true })).toHaveCount(2);

    await expect(openingExplanation).toHaveCount(1);

    const [reviewedFunding, reviewedDebt] = await Promise.all([shownMoney(fundingBalance), shownMoney(debtBalance)]);

    await capture(page, '02-review-checked', impact);

    const textScale = await page.evaluate(() => {
      const root = document.documentElement;
      const originalSize = Number.parseFloat(getComputedStyle(root).fontSize);

      root.style.setProperty('font-size', `${2 * originalSize}px`, 'important');

      return Number.parseFloat(getComputedStyle(root).fontSize) / originalSize;
    });

    expect(textScale).toBe(2);

    await expect(checkbox).toBeVisible();

    const fits = await checkbox.evaluate((element) => {
      const target = element.closest('label')!;

      return target.scrollWidth <= target.clientWidth && target.getBoundingClientRect().height >= 44;
    });

    expect(fits).toBe(true);

    await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));

    await review.getByRole('button', { name: 'Guardar importación', exact: true }).click();

    await expect(importer.getByRole('status').filter({ hasText: 'Guardado en tus datos.' })).toBeVisible();

    await expect(vaultSync(page)).toHaveText('Tus datos están sincronizados');

    await page.locator('app-personal-movements').getByRole('link', { name: 'Cuentas', exact: true }).click();

    const accounts = page.locator('app-personal-accounts');

    await expect
      .poll(() => shownMoney(accounts.getByRole('link', { name: new RegExp(funding) })))
      .toBe(reviewedFunding);

    await accounts.getByRole('link', { name: new RegExp(debt) }).click();

    await expect(accounts.locator('.workspace-summary-amount')).toHaveText(reviewedDebt);

    await capture(page, '03-debt-balance', accounts.locator('.workspace-summary'));

    await page.goto('/app/es/personal/movements');

    await page.getByLabel('Tu PIN', { exact: true }).fill(pin);

    const history = page.getByRole('list', { name: 'Lista de movimientos' });
    const expectPayments = async () => {
      for (const { date, year, amount } of payments) {
        const day = `18 de marzo de ${year}`;
        const dateHeading = history.getByRole('heading', { name: day, exact: true });
        const group = history.getByRole('list', { name: day, exact: true });
        const payment = group.locator('[data-movement-row]').filter({ hasText: paymentNote });

        await expect(dateHeading.locator('time')).toHaveAttribute('datetime', date);

        await expect(group).toHaveAccessibleName(day);

        await expect(payment).toHaveCount(1);

        await expect(payment).toContainText(`$${amount}`);
      }
    };

    await expectPayments();

    await capture(page, '04-payment-history', history);

    await page.reload();

    await page.getByLabel('Tu PIN', { exact: true }).fill(pin);

    await expectPayments();

    await page.getByRole('link', { name: 'Volver a Personal' }).click();

    await expectBalances();
  },
);
