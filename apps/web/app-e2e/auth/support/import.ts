import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { formatMoney, type ImportRow } from '@nive/finance';
import type { Locator, Page } from '@playwright/test';

import { expect } from './fixtures';
import { discardKeptChange, keptChangeDialog, keptChangeNotice } from './kept-change';
import { completeVaultPull, personalTopic, vaultSync } from './ledger';
import type { RuntimeFixture } from './runtime';

export async function openStatementDetails(review: Locator): Promise<void> {
  const disclosures = await review
    .locator('summary')
    .filter({ hasText: /^Change details$/ })
    .all();

  for (const disclosure of disclosures) {
    const open = await disclosure.locator('..').getAttribute('open');

    if (open === null) {
      await disclosure.click();
    }
  }
}

export async function expectKeptInvoiceImport(
  page: Page,
  accountName: string,
  file: string,
  saveOnPeer: () => Promise<void>,
) {
  const note = 'Synthetic invoice kept for review';
  const invoice = `<c:Comprobante xmlns:c="http://www.sat.gob.mx/cfd/4" Version="4.0" TipoDeComprobante="I"
    MetodoPago="PUE" Total="42.00" Moneda="MXN" Fecha="2026-12-14T12:00:00">
    <c:Emisor Rfc="ZZZ010101Z90"/><c:Receptor Rfc="QQQ010101Q90"/>
    <c:Conceptos><c:Concepto Descripcion="${note}"/></c:Conceptos>
    <c:Complemento><t:TimbreFiscalDigital xmlns:t="http://www.sat.gob.mx/TimbreFiscalDigital"
      UUID="4d683209-2819-4c3a-bba2-74b5bd40adb5"/></c:Complemento>
  </c:Comprobante>`;

  await mkdir(dirname(file), { recursive: true });

  await writeFile(file, invoice, { mode: 0o600 });

  await openLocalImporter(page);

  const importer = page.locator('app-local-import');
  const review = importer.locator('app-import-review');
  const rfc = importer.getByLabel('Your RFC', { exact: true });

  await importer.getByLabel('Local file', { exact: true }).setInputFiles(file);

  await expect(rfc).toBeVisible();

  await rfc.fill('ZZZ010101Z90');

  await importer.getByRole('button', { name: 'Save RFC', exact: true }).click();

  // Saving the RFC replaces the invoice proposal. Wait for the file picker to leave that saving state.
  await expect(importer.getByLabel('Local file', { exact: true })).toHaveCount(0);

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  const account = review.getByRole('combobox', { name: 'Account', exact: true });
  const [selected] = await account.selectOption({ label: `${accountName} (MXN)` }, { timeout: 10_000 });
  const income = review.getByRole('radio', { name: /^Add as new income/ });

  await expect(account).toHaveValue(selected);

  await expect(income).toBeVisible();

  await income.check();

  await review.getByRole('button', { name: 'Review', exact: true }).click();

  await expect(review.getByRole('heading', { name: 'Review before saving' })).toBeVisible();

  await page.route(
    '**/sync/push',
    async (route) => {
      try {
        await saveOnPeer();
      } finally {
        await route.continue();
      }
    },
    { times: 1 },
  );

  await review.getByRole('button', { name: 'Save import', exact: true }).click();

  const notice = keptChangeNotice(page);
  const dialog = keptChangeDialog(page);

  await expect(notice).toContainText(note, { timeout: 45_000 });

  await notice.getByRole('button', { name: 'Review change', exact: true }).click();

  await expect(dialog).toContainText(note);

  await expect(dialog.getByRole('button', { name: 'Save change', exact: true })).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Close review', exact: true }).click();

  await discardKeptChange(page);

  await expect(notice).toHaveCount(0);

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await review.getByRole('link', { name: 'Import', exact: true }).click({ timeout: 10_000 });

  await expect(importer.getByLabel('Local file', { exact: true })).toBeVisible();
}

export async function openLocalImporter(page: Page): Promise<void> {
  const importer = page.locator('app-local-import');
  const details = importer.locator(':scope > details');

  const disclosureCount = await details.count();

  if (disclosureCount) {
    const open = await details.getAttribute('open');

    if (open === null) {
      await details.locator(':scope > summary').click();
    }

    await expect(details).toHaveJSProperty('open', true);

    return;
  }

  if (!page.url().includes('/personal/movements/add/import')) {
    await personalTopic(page, 'movements');

    await page.getByRole('link', { name: 'Add movement', exact: true }).click();

    await page.getByRole('link', { name: 'Import bank statement', exact: true }).click();
  }

  await expect(importer.getByLabel('Local file', { exact: true })).toBeVisible();
}

export async function writeRuntimeCsv(path: string, accountId: string, rows: ImportRow[]) {
  const bytes = Buffer.from(
    [
      'date,kind,amount,currency,note,reference',
      ...rows.map(({ date, kind, amountMinor, currency, note, source }) =>
        [date, kind, formatMoney(amountMinor!, currency!), currency, note, source.reference].join(','),
      ),
    ].join('\n'),
  );
  const digest = createHash('sha256').update(bytes).digest('hex');

  await writeFile(path, bytes, { mode: 0o600 });

  return {
    requestId: crypto.randomUUID(),
    groups: [
      {
        account: { id: accountId },
        rows: rows.map((row, index) => ({ ...row, file: { digest, position: { row: index + 2 } } })),
        budgets: [],
      },
    ],
  };
}

export async function expectPairedImportReplay(
  page: Page,
  local: RuntimeFixture,
  statement: string,
  account: { id: string; name: string },
  importedRows: number,
) {
  const importer = page.locator('app-local-import');
  const review = importer.locator('app-import-review');
  const upload = async (path: string) => {
    await importer.locator('input[type=file]').setInputFiles(path);

    await importer.getByRole('button', { name: 'Review assigned rows' }).click();
  };

  await openLocalImporter(page);

  await upload(statement);

  await expect(review.getByText('Already imported', { exact: true })).toHaveCount(importedRows);

  await expect(review.getByRole('radio')).toHaveCount(0);

  await review.getByRole('button', { name: "Don't save anything" }).click();

  const row: ImportRow = {
    source: { format: 'csv', row: 2 },
    kind: 'expense',
    date: '2026-10-23',
    currency: 'MXN',
    amountMinor: '725',
    note: 'Synthetic browser import',
    category: 'Books',
    needsReview: false,
  };
  const browserStatement = join(local.directory, 'browser-statement.csv');
  const batch = join(local.directory, 'browser-batch.json');
  const input = await writeRuntimeCsv(browserStatement, account.id, [row]);

  await upload(browserStatement);

  await review.getByRole('combobox', { name: 'Account', exact: true }).selectOption({ label: `${account.name} (MXN)` });

  await openStatementDetails(review);

  await review.getByRole('textbox', { name: 'Budget category' }).fill('Books');

  await expect(review.getByRole('radio', { name: 'Add movement' })).toBeChecked();

  await review.getByRole('button', { name: 'Review all' }).click();

  await completeVaultPull(page, () => review.getByRole('button', { name: 'Save import' }).click());

  await expect(vaultSync(page)).toHaveText('Your data is synced');

  await writeFile(batch, JSON.stringify(input), { mode: 0o600 });

  const replay = local.command(['import', '--batch', batch]);

  try {
    await replay.respond('Apply this plan? [y/N] ', 'y');

    await replay.success();

    expect(replay.output()).toContain('Post 0 · Link 0 · Skip 0 · Replay 1');
    expect(replay.output()).toContain('This import is already in the vault.');
  } finally {
    replay.child.kill();
  }

  await personalTopic(page, 'movements');

  const movements = page.getByRole('list', { name: 'Movement list' });

  await expect(movements.locator('[data-movement-row]').filter({ hasText: row.note })).toHaveCount(1);
}
