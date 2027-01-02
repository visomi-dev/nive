import { mkdir, writeFile } from 'node:fs/promises';

import type { Page, TestInfo } from '@playwright/test';

import { expectCenteredActionRow } from './support/action-layout';
import { expect, test } from './support/fixtures';
import { openLocalImporter, openStatementDetails } from './support/import';
import { personalTopic, setLedgerDay } from './support/ledger';
import {
  button,
  completeGuidedPinSetup,
  editWelcomeBudget,
  finishWithoutHousehold,
  heading,
  radio,
  reloadGuidedVault,
  startHandoff,
} from './support/welcome';

async function startGuidedImport(page: Page, goal = 'Make it to payday'): Promise<void> {
  await startHandoff(page);

  await setLedgerDay(page, '2026-12-14');

  await radio(page, goal).check();

  await button(page, 'Continue').click();

  await button(page, 'Continue').click();

  await radio(page, 'Upload my bank statement').check();

  await button(page, 'Continue').click();

  await expect(
    page.getByText('Step 4 of 8', { exact: true }).or(page.getByText('Step 4 of 9', { exact: true })),
  ).toBeVisible();

  await completeGuidedPinSetup(page);

  await expect(page).toHaveURL('/app/en/welcome');

  await expect(heading(page, 'Import movements')).toBeFocused();
}

async function newStatementAccount(page: Page, name: string): Promise<void> {
  const review = page.locator('app-import-review');

  await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption('new');

  await review.getByRole('textbox', { name: 'Account name', exact: true }).fill(name);

  await review.getByRole('combobox', { name: 'Currency', exact: true }).first().selectOption('MXN');

  await review.getByRole('textbox', { name: 'Opening amount', exact: true }).fill('0');
}

async function writeImportFixture(info: TestInfo, name: string, contents: string): Promise<string> {
  const file = info.outputPath(name);

  await mkdir(info.outputDir, { recursive: true });

  await writeFile(file, contents);

  return file;
}

function welcomeRequestIds(page: Page): Promise<{ saveId: string; importId: string }> {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith('nive:g1:nive:welcome:'))!;
    const { saveId, importId } = JSON.parse(localStorage.getItem(key)!);

    return { saveId, importId };
  });
}

test(
  'maps, reviews and saves CSV movements in Welcome and prevents replay',
  { tag: '@welcome' },
  async ({ page }, info) => {
    test.slow();

    await startGuidedImport(page);

    const requestIds = await welcomeRequestIds(page);

    expect(requestIds.importId).toMatch(/^[\da-f-]{36}$/);
    expect(requestIds.importId).not.toBe(requestIds.saveId);

    const importer = page.locator('app-local-import');
    const review = page.locator('app-import-review');
    const file = await writeImportFixture(
      info,
      'sample.csv',
      'memo,value,day,type,code,ref\nSynthetic notebook,24.50,2026-12-14,expense,MXN,ONE\nSynthetic pen,2,2026-12-14,expense,MXN,TWO',
    );
    const loadCsv = async () => {
      await importer.getByLabel('Local file', { exact: true }).setInputFiles(file);

      for (const [name, value] of Object.entries({
        Note: '0',
        Amount: '1',
        Date: '2',
        'Movement type': '3',
        Currency: '4',
        Reference: '5',
      })) {
        await importer.getByRole('combobox', { name, exact: true }).selectOption(value);
      }

      await button(page, 'Review assigned rows').click();
    };
    const approve = button(page, 'Save import');
    const writes: string[] = [];

    page.on('request', (request) => {
      if (request.url().endsWith('/sync/push')) {
        writes.push(request.method());
      }
    });

    await loadCsv();

    await expect(approve).toHaveCount(0);

    await newStatementAccount(page, 'Synthetic checking');

    await openStatementDetails(review);

    const categories = await review.getByRole('textbox', { name: 'Budget category' }).all();

    for (const category of categories) {
      await category.fill('My spending');
    }

    await button(page, 'Review all').click();

    const notebook = review.getByRole('listitem').filter({ hasText: 'Synthetic notebook' });
    const pen = review.getByRole('listitem').filter({ hasText: 'Synthetic pen' });

    await expect(notebook.getByText('$24.50', { exact: true })).toBeVisible();

    await expect(pen.getByText('$2', { exact: true })).toBeVisible();

    expect(writes).toHaveLength(0);

    await approve.click();

    await expect(heading(page, 'How much do you want to spend each month?')).toBeFocused();

    await expect(page.getByText('Step 7 of 8', { exact: true })).toBeVisible();

    await expect(radio(page, '$12,000 MXN')).toBeChecked();

    await button(page, 'Continue').click();

    await finishWithoutHousehold(page);

    await expect(heading(page, 'Your budget is ready')).toBeFocused();

    await expect(page.getByText('2 movements imported', { exact: true })).toBeVisible();

    await reloadGuidedVault(page);

    await expect(heading(page, 'Your budget is ready')).toBeFocused();

    await expect(page.getByText('2 movements imported', { exact: true })).toHaveCount(1);

    await expect(importer).toHaveCount(0);

    const restoredIds = await welcomeRequestIds(page);

    expect(restoredIds).toEqual(requestIds);

    await button(page, 'Go to Home').click();

    await personalTopic(page, 'budget');

    await page
      .getByRole('link')
      .filter({ has: page.getByText('My spending', { exact: true }) })
      .click();

    const budget = page.getByRole('region', { name: 'My spending', exact: true });

    await expect(budget.locator('dd')).toHaveText(['$12,000', '$0']);

    await expect(budget.locator('.workspace-summary-amount')).toHaveText('$12,000');

    await editWelcomeBudget(budget, 'Edit budget');

    await personalTopic(page, 'movements');

    const movements = page.getByRole('list', { name: 'Movement list' });

    await expect(movements.locator('[data-movement-row]')).toHaveCount(2);

    await expect(movements.getByText('Synthetic notebook', { exact: true })).toBeVisible();

    await expect(movements.getByText('Synthetic pen', { exact: true })).toBeVisible();

    await openLocalImporter(page);

    await loadCsv();

    await expect(review.getByText('Already imported', { exact: true })).toHaveCount(2);

    await review.getByRole('button', { name: 'Review all', exact: true }).click();

    await expect(approve).toBeDisabled();

    await review.getByRole('link', { name: 'Import', exact: true }).click();

    await personalTopic(page, 'movements');

    await expect(movements.locator('[data-movement-row]')).toHaveCount(2);

    await personalTopic(page, 'budget');

    await expect(
      page.locator('app-personal-budgets li').filter({ has: page.getByRole('link', { name: /My spending/ }) }),
    ).toHaveCount(1);

    await personalTopic(page, 'accounts');

    await expect(
      page
        .locator('app-personal-accounts')
        .getByRole('link')
        .filter({ has: page.getByText('Main account', { exact: true }) }),
    ).toHaveCount(1);
  },
);

test(
  'requires CFDI settlement confirmation before importing into a savings account',
  { tag: '@welcome' },
  async ({ page }, info) => {
    test.slow();

    await startGuidedImport(page, 'Save for something');

    const requestIds = await welcomeRequestIds(page);
    const rfc = page.getByLabel('Your RFC', { exact: true });

    await expect(rfc).toHaveCount(0);

    const file = await writeImportFixture(
      info,
      'invoice.xml',
      `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I" MetodoPago="PUE"
        Total="250.00" Moneda="MXN" Fecha="2026-12-14T12:00:00">
      <c:Emisor Rfc="ZZZ010101Z90"/><c:Receptor Rfc="QQQ010101Q90"/>
      <c:Conceptos><c:Concepto Descripcion="Synthetic settled invoice"/></c:Conceptos>
      <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital" UUID="bf56ccf0-e809-4df2-b237-6817ac1aee02"/></c:Complemento>
    </c:Comprobante>`,
    );

    const fileInput = page.getByLabel('Local file', { exact: true });

    await fileInput.setInputFiles(file);

    await expect(rfc).toBeVisible();

    await rfc.fill('ZZZ010101Z90');

    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/sync/push') && response.ok()),
      button(page, 'Save RFC').click(),
    ]);

    await expect(heading(page, 'Review the invoice')).toBeFocused();

    await expect(button(page, 'Choose an option')).toBeDisabled();

    await page.getByRole('link', { name: 'Import', exact: true }).click();

    await expect(page.getByRole('status').filter({ hasText: 'Your RFC was saved.' })).toBeVisible();

    const abandoned = await writeImportFixture(
      info,
      'abandoned.csv',
      'date,kind,amount,currency,note\n2026-12-14,income,50,MXN,Unapproved synthetic row',
    );

    await fileInput.setInputFiles(abandoned);

    await expect(rfc).toHaveCount(0);

    await button(page, 'Review assigned rows').click();

    await expect(heading(page, 'Review the bank statement')).toBeVisible();

    await reloadGuidedVault(page);

    await expect(heading(page, 'Import movements')).toBeFocused();

    const restoredIds = await welcomeRequestIds(page);

    expect(restoredIds).toEqual(requestIds);

    await expect(rfc).toHaveCount(0);

    await fileInput.setInputFiles(file);

    await page.getByRole('link', { name: 'Import', exact: true }).click();

    await expect(rfc).toHaveValue('ZZZ010101Z90');

    await button(page, 'Return to review').click();

    const review = page.locator('app-import-review');
    const approve = button(page, 'Save import');

    await newStatementAccount(page, 'Synthetic statement');

    const settlement = review.getByRole('radio', { name: /^Add as new income/ });

    await expect(settlement).not.toBeChecked();

    await expect(button(page, 'Choose an option')).toBeDisabled();

    await settlement.check();

    await button(page, 'Review').click();

    await review.getByText('View details', { exact: true }).click();

    await expect(review.getByText(/Confirm payment and add transaction.*Synthetic settled invoice/)).toBeVisible();

    await approve.click();

    await expect(heading(page, 'How much will you save?')).toBeFocused();

    await button(page, 'Continue').click();

    await expect(heading(page, 'When do you want to reach your goal?')).toBeFocused();

    await button(page, 'Continue').click();

    await finishWithoutHousehold(page);

    await expect(heading(page, 'Your savings goal is ready')).toBeFocused();

    await expect(page.getByText('1 movement imported', { exact: true })).toBeVisible();

    await button(page, 'Go to Home').click();

    await personalTopic(page, 'goals');

    await page
      .getByRole('link')
      .filter({ has: page.getByText('My savings goal', { exact: true }) })
      .click();

    const goal = page.getByRole('region', { name: 'My savings goal', exact: true });

    await expect(goal.locator('.workspace-summary-amount')).toHaveText('$0');

    await expect(goal).toContainText('Target $6,000 by');

    await personalTopic(page, 'movements');

    const movements = page.getByRole('list', { name: 'Movement list' });

    await expect(movements.locator('[data-movement-row]').filter({ hasText: 'Synthetic settled invoice' })).toHaveCount(
      1,
    );

    await expect(movements.locator('[data-movement-row]')).toHaveCount(1);
  },
);

test('asks for the file again on reload and can skip the import', { tag: '@welcome' }, async ({ page }, info) => {
  test.slow();

  await startGuidedImport(page);

  const input = page.getByLabel('Local file', { exact: true });

  const file = await writeImportFixture(
    info,
    'sample.csv',
    'date,kind,amount,currency,note\n2026-12-14,expense,50,MXN,Synthetic unapproved expense',
  );

  await input.setInputFiles(file);

  await button(page, 'Review assigned rows').click();

  await expect(heading(page, 'Review the bank statement')).toBeVisible();

  await reloadGuidedVault(page);

  await expect(heading(page, 'Import movements')).toBeFocused();

  await expect(input).toBeVisible();

  await expect(input).toHaveValue('');

  await expect(heading(page, 'Review the bank statement')).toHaveCount(0);

  const skipImport = button(page, 'Skip import for now');

  await page.setViewportSize({ width: 390, height: 844 });

  await expectCenteredActionRow(button(page, 'Back'), skipImport);

  await skipImport.click();

  await expect(heading(page, 'How much do you want to spend each month?')).toBeFocused();

  await button(page, 'Continue').click();

  await finishWithoutHousehold(page);

  await expect(heading(page, 'Your budget is ready')).toBeFocused();

  await expect(page.getByText(/movements? imported/)).toHaveCount(0);

  await button(page, 'Go to Home').click();

  await expect(page.getByText('Left to spend $12,000', { exact: true })).toBeVisible();
});
