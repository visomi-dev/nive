import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { tsImport } from 'tsx/esm/api';

import { maxStatementFileRows } from './import-limits';
import { mapImportTable, readImportCsv, readImportWorkbook } from './import-file-table';
import { classifyImportReconciliation, validateImportReconciliation } from './import-reconciliation';
import { applyImportReconciliation } from './import-reconciliation-apply';
import { addAccount, emptyLedger, ledgerSchema, parseLedger, renameAccount, type Ledger } from './ledger';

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
});

it.each([2001, 2100])('reports the row limit when reading a CSV with %i data rows', (count) => {
  expect(() => readImportCsv(`date,amount\n${'2026-02-05,-0.09\n'.repeat(count)}`)).toThrow('file_rows_limit');
});

it('counts data rows and keeps logical record numbers for a CSV with blank records', () => {
  const text = `date,amount,note\n${'\n'.repeat(2102)}${'2026-02-05,-0.09,"one\ntwo"\n'.repeat(2000)}`;
  const table = readImportCsv(text, ',');

  expect(table.rows).toHaveLength(2000);
  expect(table.rows[0]).toMatchObject({ row: 2104, cells: ['2026-02-05', '-0.09', 'one\ntwo'] });
  expect(table.rows.at(-1)?.row).toBe(4103);
  expect(() => readImportCsv(`${text}2026-02-06,-0.09,synthetic`, ',')).toThrow('file_rows_limit');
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

it('keeps worksheets distinct when their names normalize to the same locator', async () => {
  const files = await workbookFiles();
  const workbook = 'xl/workbook.xml';
  const relationships = 'xl/_rels/workbook.xml.rels';

  files[workbook] = strToU8(
    strFromU8(files[workbook])
      .replace('Synthetic bank', 'Movimientos (MXN)')
      .replace('</sheets>', '<sheet name="Movimientos _MXN_" sheetId="2" r:id="rId2"/></sheets>'),
  );
  files[relationships] = strToU8(
    strFromU8(files[relationships]).replace(
      '</Relationships>',
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
    ),
  );
  files['xl/worksheets/sheet2.xml'] = files['xl/worksheets/sheet1.xml'];

  const tables = await readImportWorkbook(Uint8Array.from(zipSync(files)).buffer);
  const sources = tables.map(
    (table) => mapImportTable(table, { date: 0, dateFormat: 'dd-mm-yyyy', amount: 1, fixedCurrency: 'MXN' })[0].source,
  );

  expect(tables.map(({ sheet }) => sheet)).toEqual(['Movimientos (MXN)', 'Movimientos _MXN_']);
  expect(sources).toEqual([
    { format: 'xlsx', sheet: 'Movimientos _MXN_-2', row: 3 },
    { format: 'xlsx', sheet: 'Movimientos _MXN_', row: 3 },
  ]);
});

const serialize = (ledger: Ledger): unknown => JSON.parse(JSON.stringify(ledgerSchema.parse(ledger)));

describe('Personal ledger compatibility with runtime 0.1.1', () => {
  const source = 'libs/shared/finance/src/lib';
  // The pre-PR ledger parser shipped with @gonive/mcp 0.1.1.
  const baseline = '8c274cafddd63ca7f1f4c8d7a194e4fdb0a7a282';
  const root = new URL('../../../../../', import.meta.url);
  const accountId = '10000000-0000-4000-8000-000000000001';
  let directory: string;
  let released: { parseLedger: (input: unknown) => Ledger };

  beforeAll(async () => {
    const archive = execFileSync('git', ['archive', '--format=zip', baseline, source], { cwd: root });
    const temporary = fileURLToPath(new URL('tmp/', root));

    await mkdir(temporary, { recursive: true });

    const created = await mkdtemp(join(temporary, 'ledger-0.1.1-'));
    const files = unzipSync(archive, { filter: ({ name }) => name.endsWith('.ts') && !name.endsWith('.spec.ts') });

    directory = created;

    await Promise.all(
      Object.entries(files).map(([name, contents]) => writeFile(join(directory, name.split('/').at(-1)!), contents)),
    );

    const parser = await tsImport(join(directory, 'ledger.ts'), import.meta.url);

    released = parser;
  });

  afterAll(async () => {
    if (directory) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each([1, 2] as const)('keeps an ordinary version %i save readable by the released parser', (version) => {
    const ledger = addAccount({ ...emptyLedger(), version }, accountId, {
      name: 'Synthetic account',
      currency: 'MXN',
      openingMinor: '0',
    });
    const saved = serialize(renameAccount(ledger, accountId, 'Renamed synthetic account'));

    expect(saved).toMatchObject({ version });
    expect(released.parseLedger(saved)).toEqual({ ...parseLedger(saved), version: 2 });
  });

  it.each([
    ['Synthetic bank', 'post', 'Synthetic bank'],
    ['Movimientos (MXN)', 'post', 'Movimientos _MXN_'],
    ['Movimientos (MXN)', 'skip', 'Movimientos _MXN_'],
    ['  Dépôts_2.1- A  ', 'post', 'Dépôts_2.1- A'],
    ['(ABCDEFGHIJKLMNOPQRSTUVWXYZZYXW)', 'post', '_ABCDEFGHIJKLMNOPQRSTUVWXYZZYXW'],
  ] as const)('writes worksheet %j with action %s in the released schema', async (sheet, action, storedSheet) => {
    const files = await workbookFiles();
    const workbook = 'xl/workbook.xml';

    files[workbook] = strToU8(strFromU8(files[workbook]).replace('Synthetic bank', sheet));

    const bytes = Uint8Array.from(zipSync(files));
    const [table] = await readImportWorkbook(bytes.buffer);
    const rows = mapImportTable(table, { date: 0, dateFormat: 'dd-mm-yyyy', amount: 1, fixedCurrency: 'MXN' });
    const ledger = addAccount(emptyLedger(), accountId, {
      name: 'Synthetic account',
      currency: 'MXN',
      openingMinor: '0',
    });
    const batch = { requestId: crypto.randomUUID(), groups: [{ account: { id: accountId }, rows, budgets: [] }] };
    const draft = await classifyImportReconciliation(ledger, batch, [
      {
        position: { group: 1, row: 1 },
        movementId: crypto.randomUUID(),
        file: {
          kind: 'file',
          digest: createHash('sha256').update(bytes).digest('hex'),
          position: { sheet, row: 3 },
        },
      },
    ]);
    const approved = await validateImportReconciliation(ledger, {
      ...draft,
      rows: draft.rows.map((row) => ({ ...row, decision: { action } })),
    });
    const imported = await applyImportReconciliation(ledger, approved, [accountId]);
    const saved = serialize(imported);
    const reopened = released.parseLedger(saved);

    expect(reopened).toEqual(parseLedger(saved));
    expect(reopened.version).toBe(2);
    expect(reopened.imports[0].rowOutcomes).toMatchObject([
      { sourceIdentity: { position: { sheet: storedSheet, row: 3 } } },
    ]);
    expect(reopened.movements).toMatchObject(action === 'post' ? [{ sources: [{ sheet: storedSheet, row: 3 }] }] : []);

    const replay = await classifyImportReconciliation(
      reopened,
      { ...batch, requestId: crypto.randomUUID() },
      draft.rowOptions,
    );

    expect(replay.rows[0].recordedOutcome?.outcome).toBe(action);
  });
});

it.each(['BM3', 'B2002', 'B12002'])(
  'rejects a sparse XLSX whose actual cell %s exceeds the preflight limits',
  async (cell) => {
    const files = await workbookFiles();

    files['xl/worksheets/sheet1.xml'] = strToU8(
      `<worksheet><dimension ref="A1:B3"/><sheetData><row r="3"><c r="${cell}"><v>1</v></c></row></sheetData></worksheet>`,
    );

    const rowLimit = cell === 'B12002' ? maxStatementFileRows : undefined;

    await expect(readImportWorkbook(Uint8Array.from(zipSync(files)).buffer, rowLimit)).rejects.toThrow(
      'file_table_invalid',
    );
  },
);

it.each([102, 2001, 12001])('reads XLSX cell B%i within the applicable row limit', async (row) => {
  const files = await workbookFiles();

  files['xl/worksheets/sheet1.xml'] = strToU8(
    `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Date</t></is></c></row><row r="${row}"><c r="B${row}"><v>1</v></c></row></sheetData></worksheet>`,
  );

  const [table] = await readImportWorkbook(
    Uint8Array.from(zipSync(files)).buffer,
    row > 2001 ? maxStatementFileRows : undefined,
  );

  expect(table.rows).toMatchObject([{ row }]);
});

it('rejects XLSX cells and decompression beyond the workbook budgets', async () => {
  const files = await workbookFiles();
  const path = 'xl/worksheets/sheet1.xml';
  const rows = `<row r="1">${'<c r="A1"><v>1</v></c>'.repeat(64)}</row>`;

  files[path] = strToU8(`<worksheet><sheetData>${rows.repeat(4001)}</sheetData></worksheet>`);

  await expect(readImportWorkbook(Uint8Array.from(zipSync(files)).buffer, maxStatementFileRows)).rejects.toThrow(
    'file_table_invalid',
  );

  // The compressed archive is small even though this one XML entry exceeds the expanded limit.
  files[path] = strToU8(`<worksheet>${' '.repeat(20 * 1024 * 1024)}</worksheet>`);

  await expect(readImportWorkbook(Uint8Array.from(zipSync(files)).buffer, maxStatementFileRows)).rejects.toThrow(
    'file_table_invalid',
  );
});

it('accepts exactly 12,000 CSV rows for the runtime and rejects the next row', () => {
  const line = '2026-02-05,-0.09\n';
  const text = `date,amount\n${line.repeat(maxStatementFileRows)}`;

  expect(readImportCsv(text, ',', maxStatementFileRows).rows).toHaveLength(maxStatementFileRows);
  expect(() => readImportCsv(text + line, ',', maxStatementFileRows)).toThrow('file_rows_limit');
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
