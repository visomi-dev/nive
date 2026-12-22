import { readFile } from 'node:fs/promises';

import { strToU8, unzipSync, zipSync } from 'fflate';

import { mapImportTable, readImportCsv, readImportWorkbook } from './import-file-table';

it('maps BOM, semicolon, date formats, debit and credit columns and exact decimal comma amounts', () => {
  const table = readImportCsv(
    '\uFEFFFecha;Cargo;Abono;Concepto;Ref\r\n31/10/2026;1.234,50;;Papel;TEST-1\r\n01/11/2026;0;0,10;Abono;TEST-2\r\n31/02/2026;1,23;4,56;;',
  );
  const rows = mapImportTable(table, {
    date: 0,
    dateFormat: 'dd/mm/yyyy',
    debit: 1,
    credit: 2,
    fixedCurrency: 'MXN',
    note: 3,
    reference: 4,
    decimal: ',',
    thousands: '.',
  });

  expect(table.delimiter).toBe(';');
  expect(rows).toMatchObject([
    { date: '2026-10-31', kind: 'expense', amountMinor: '123450', note: 'Papel', needsReview: false },
    { date: '2026-11-01', kind: 'income', amountMinor: '10', needsReview: false },
    { date: null, kind: null, amountMinor: null, needsReview: true },
  ]);
  const mapping = { date: 0, dateFormat: 'd/m/yy' as const, amount: 1, fixedCurrency: 'MXN' as const };

  expect(mapImportTable(readImportCsv('date,amount\n5/2/26,-0.09'), mapping)[0]).toMatchObject({
    date: '2026-02-05',
    amountMinor: '9',
    kind: 'expense',
  });
  expect(() => mapImportTable(readImportCsv(`date,amount\n${'5/2/26,-0.09\n'.repeat(51)}`), mapping)).toThrow(
    'file_rows_limit',
  );
});

it('reads raw XLSX numbers as exact decimal strings and keeps the worksheet and row index', async () => {
  const bytes = await readFile(new URL('../../fixtures/synthetic-statement.xlsx', import.meta.url));
  const [table] = await readImportWorkbook(Uint8Array.from(bytes).buffer);

  expect(mapImportTable(table, { date: 0, dateFormat: 'dd-mm-yyyy', amount: 1, fixedCurrency: 'MXN' })).toMatchObject([
    {
      source: { sheet: 'Synthetic bank', row: 3 },
      date: '2026-10-28',
      amountMinor: '9007199254740993',
      kind: 'expense',
    },
  ]);
});

async function workbookFiles() {
  const bytes = await readFile(new URL('../../fixtures/synthetic-statement.xlsx', import.meta.url));

  return unzipSync(bytes);
}

it.each(['BM3', 'B102'])('rejects a sparse XLSX whose actual cell %s exceeds the preflight limits', async (cell) => {
  const files = await workbookFiles();

  files['xl/worksheets/sheet1.xml'] = strToU8(
    `<worksheet><dimension ref="A1:B3"/><sheetData><row r="3"><c r="${cell}"><v>1</v></c></row></sheetData></worksheet>`,
  );

  await expect(readImportWorkbook(Uint8Array.from(zipSync(files)).buffer)).rejects.toThrow('file_table_invalid');
});

it.each([0, 6])('rejects false ZIP expansion sizes at compression level %s', async (level) => {
  const files = await workbookFiles();
  const zip = Uint8Array.from(zipSync(files, { level: level as 0 | 6 }));
  const view = new DataView(zip.buffer);
  const directory = view.getUint32(zip.length - 22 + 16, true);

  view.setUint32(directory + 24, 1, true);

  await expect(readImportWorkbook(zip.buffer)).rejects.toThrow('file_table_invalid');
});

it('normalizes exact worksheet decimals and exponents before checking currency precision', async () => {
  const files = await workbookFiles();

  files['xl/worksheets/sheet1.xml'] = strToU8(`<worksheet><sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>
    ${['1.2300', '1E-2', '123E-3', '1E+1000000']
      .map(
        (value, index) =>
          `<row r="${index + 2}"><c r="A${index + 2}" t="inlineStr"><is><t>2026-11-10</t></is></c><c r="B${index + 2}"><v>${value}</v></c></row>`,
      )
      .join('')}
    </sheetData></worksheet>`);
  const [table] = await readImportWorkbook(Uint8Array.from(zipSync(files)).buffer);

  expect(
    mapImportTable(table, { date: 0, dateFormat: 'yyyy-mm-dd', amount: 1, fixedCurrency: 'MXN' }).map(
      ({ amountMinor }) => amountMinor,
    ),
  ).toEqual(['123', '1', null, null]);
});
