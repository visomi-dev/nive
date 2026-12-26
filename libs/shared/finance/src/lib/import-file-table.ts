import { parse } from 'csv-parse/browser/esm/sync';
import readXlsxFile from 'read-excel-file/universal-single-thread';
import { z } from 'zod';

import { maxPersonalImportRows, maxStatementFileRows } from './import-limits';
import { currency, parseMoney, positiveMinor, type Currency } from './accounts';
import { importSource } from './import-evidence';
import { checkedWorkbookArchive, maxWorkbookColumns } from './import-xlsx-archive';
import type { ImportRow } from './imports';

export const maxImportFileBytes = 5 * 1024 * 1024;
export const maxImportFileRows = maxPersonalImportRows;
export const csvDelimiter = z.enum([',', ';', '\t']);
export const importDateFormat = z.enum(['yyyy-mm-dd', 'dd/mm/yyyy', 'dd-mm-yyyy', 'd/m/yy']);
export const importThousands = z.enum([',', '.', ' ']);
const column = z
  .number()
  .int()
  .min(0)
  .max(maxWorkbookColumns - 1);

export const fileColumnMapping = z
  .strictObject({
    date: column,
    dateFormat: importDateFormat,
    amount: column.optional(),
    kind: column.optional(),
    debit: column.optional(),
    credit: column.optional(),
    currency: column.optional(),
    fixedCurrency: currency.optional(),
    decimal: z.enum(['.', ',']).optional(),
    thousands: importThousands.optional(),
    note: column.optional(),
    reference: column.optional(),
  })
  .refine((mapping) => {
    const signed = mapping.amount !== undefined;
    const split = mapping.debit !== undefined && mapping.credit !== undefined && mapping.debit !== mapping.credit;

    return (
      (signed ? mapping.debit === undefined && mapping.credit === undefined : split && mapping.kind === undefined) &&
      (mapping.currency === undefined) !== (mapping.fixedCurrency === undefined) &&
      (mapping.decimal ?? '.') !== mapping.thousands
    );
  });
export type FileColumnMapping = z.infer<typeof fileColumnMapping>;

type NumericCell = { decimal: string };
type Cell = string | NumericCell | Date | boolean | null;
export type ImportTable = {
  format: 'csv' | 'xlsx';
  delimiter?: z.infer<typeof csvDelimiter>;
  sheet?: string;
  sourceSheet?: string;
  headers: string[];
  rows: { row: number; cells: Cell[] }[];
};

export function importFileFormat(name: string) {
  switch (name.slice(name.lastIndexOf('.')).toLowerCase()) {
    case '.xml':
      return 'cfdi';
    case '.csv':
      return 'csv';
    case '.xlsx':
      return 'xlsx';
    default:
      throw new Error('file_format_invalid');
  }
}

function cellText(cell: Cell | undefined): string {
  if (cell instanceof Date) {
    return Number.isFinite(cell.getTime()) ? cell.toISOString().slice(0, 10) : '';
  }

  return typeof cell === 'object' && cell ? cell.decimal : String(cell ?? '').trim();
}

function table(records: Cell[][], source: Omit<ImportTable, 'headers' | 'rows'>): ImportTable {
  if (!records.length || records.some((cells) => cells.length > maxWorkbookColumns)) {
    throw new Error('file_table_invalid');
  }

  const [first, ...body] = records;
  const headers = first.map(cellText);
  const rows = body.flatMap((cells, index) =>
    cells.some((cell) => cellText(cell) !== '') ? [{ row: index + 2, cells }] : [],
  );

  return { ...source, headers, rows };
}

export function readImportCsv(
  text: string,
  delimiter?: z.infer<typeof csvDelimiter>,
  rowLimit = maxImportFileRows,
): ImportTable {
  const maxRows = Math.min(rowLimit, maxStatementFileRows);
  const candidates = (delimiter ? [delimiter] : csvDelimiter.options).flatMap((candidate) => {
    let headers: string[] = [];
    const rows: ImportTable['rows'] = [];

    try {
      parse(text, {
        bom: true,
        delimiter: candidate,
        relax_column_count: true,
        max_record_size: 8192,
        on_record(cells: string[], { records: row }) {
          if (cells.length > maxWorkbookColumns || (row === 1 && cells.length < 2)) {
            throw new Error('file_table_invalid');
          }

          if (row === 1) {
            headers = cells.map(cellText);
          } else if (cells.some((cell) => cell.trim())) {
            rows.push({ row, cells });

            if (rows.length > maxRows) {
              throw new Error('file_rows_limit');
            }
          }

          return null;
        },
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'file_rows_limit') {
        return [];
      }
    }

    return rows.length ? [{ format: 'csv' as const, delimiter: candidate, headers, rows }] : [];
  });

  if (candidates.length && candidates.every(({ rows }) => rows.length > maxRows)) {
    throw new Error('file_rows_limit');
  }

  if (candidates.length !== 1) {
    throw new Error(candidates.length ? 'file_delimiter_ambiguous' : 'file_table_invalid');
  }

  return candidates[0];
}

export async function readImportWorkbook(bytes: ArrayBuffer, rowLimit = maxImportFileRows): Promise<ImportTable[]> {
  const sheets = await readXlsxFile<NumericCell>(
    checkedWorkbookArchive(bytes, Math.min(rowLimit, maxStatementFileRows) + 1),
    {
      parseNumber: (decimal) => ({ decimal }),
    },
  );
  const names = new Set(sheets.map(({ sheet }) => sheet));
  const used = new Set<string>();
  const sheetName = importSource.shape.sheet.unwrap();
  const worksheetLabel = z.string().regex(/^[^\p{Cc}\p{Cf}]+$/u);

  return sheets
    .filter(({ data }) => data.length)
    .map(({ sheet, data }) => {
      const normalized = sheetName.parse(sheet);
      let name = normalized;

      // Keep worksheet occurrences distinct when normalization produces the same name.
      for (let index = 2; used.has(name) || (name !== sheet && names.has(name)); index++) {
        const suffix = `-${index}`;

        name = sheetName.parse(`${normalized.slice(0, 31 - suffix.length)}${suffix}`);
      }

      used.add(name);

      return table(data, {
        format: 'xlsx',
        sheet: worksheetLabel.parse(sheet),
        ...(name !== sheet && { sourceSheet: name }),
      });
    });
}

const sample = (cells: Cell[]) => cells.map((cell) => cellText(cell).slice(0, 240));

export function previewImportTable({ format, delimiter, sheet, sourceSheet, headers, rows }: ImportTable) {
  return {
    format,
    delimiter,
    sheet,
    ...(sourceSheet && { sourceSheet }),
    headers: sample(headers),
    rows: rows.slice(0, 5).map(({ row, cells }) => ({ row, cells: sample(cells) })),
  };
}

function statementDate(cell: Cell | undefined, format: FileColumnMapping['dateFormat']): string | null {
  const raw = cellText(cell);

  if (cell instanceof Date || format === 'yyyy-mm-dd') {
    return z.iso.date().safeParse(raw).data ?? null;
  }

  const patterns = {
    'dd/mm/yyyy': /^(\d{2})\/(\d{2})\/(\d{4})$/,
    'dd-mm-yyyy': /^(\d{2})-(\d{2})-(\d{4})$/,
    'd/m/yy': /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/,
  };
  const pattern = patterns[format];
  const match = pattern.exec(raw);

  if (!match) {
    return null;
  }

  const [, day, month, year] = match;
  const fullYear = format === 'd/m/yy' ? `20${year}` : year;

  return z.iso.date().safeParse(`${fullYear}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`).data ?? null;
}

function normalizeStatementDecimal(raw: string, { decimal = '.', thousands }: FileColumnMapping): string | null {
  const [whole, fraction, extra] = raw.split(decimal);
  const groups = thousands ? whole.split(thousands) : [whole];
  const [leading, ...rest] = groups;
  const groupingValid =
    !rest.length || (/^[+-]?\d{1,3}$/.test(leading) && rest.every((group) => /^\d{3}$/.test(group)));
  const fractionValid = fraction === undefined || /^\d+$/.test(fraction);

  if (extra !== undefined || !/^[+-]?\d+$/.test(leading) || !groupingValid || !fractionValid) {
    return null;
  }

  return groups.join('') + (fraction === undefined ? '' : `.${fraction}`);
}

// Keep the spreadsheet value exact through exponent shifts and removal of insignificant zeros.
function normalizeSpreadsheetDecimal(raw: string): string | null {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(raw);

  if (!match) {
    return null;
  }

  const [, sign, whole, fraction = '', exponent = '0'] = match;
  const digits = whole + fraction;
  const significant = digits.replace(/^0+/, '').replace(/0+$/, '');

  if (!digits.length || !significant.length) {
    return digits.length ? '0' : null;
  }

  const point = whole.length + Number(exponent) - (digits.length - digits.replace(/^0+/, '').length);

  // parseMoney accepts at most 18 whole digits and 3 fractional digits.
  if (!Number.isSafeInteger(point) || point > 18 || significant.length - point > 3) {
    return null;
  }

  const absolute =
    point <= 0
      ? `0.${'0'.repeat(-point)}${significant}`
      : significant.padEnd(point, '0').slice(0, point) +
        (point < significant.length ? `.${significant.slice(point)}` : '');

  return (sign === '-' ? sign : '') + absolute;
}

// Numeric XLSX cells already have a locale-independent decimal representation.
function statementMinor(cell: Cell | undefined, code: Currency, mapping: FileColumnMapping): string | null {
  if (cell instanceof Date || typeof cell === 'boolean' || cell == null) {
    return null;
  }

  const raw =
    typeof cell === 'string'
      ? normalizeStatementDecimal(cellText(cell), mapping)
      : normalizeSpreadsheetDecimal(cell.decimal);

  if (raw === null) {
    return null;
  }

  try {
    return parseMoney(raw.replace(/^\+/, '').replace(/^(-?)0+(?=\d)/, '$1'), code);
  } catch {
    return null;
  }
}

function statementAmount(cell: (index?: number) => Cell | undefined, code: Currency, mapping: FileColumnMapping) {
  if (mapping.amount !== undefined) {
    return signedAmount(cell, code, mapping, mapping.amount);
  }

  return splitAmount(cell, code, mapping);
}

function signedAmount(
  cell: (index?: number) => Cell | undefined,
  code: Currency,
  mapping: FileColumnMapping,
  amount: number,
) {
  const value = statementMinor(cell(amount), code, mapping);
  const signedKind = value?.startsWith('-') ? 'expense' : 'income';
  const kind =
    mapping.kind === undefined
      ? signedKind
      : (z.enum(['income', 'expense']).safeParse(cellText(cell(mapping.kind))).data ?? null);

  const valid = value && value !== '0' && (!value.startsWith('-') || kind === 'expense');

  return { kind: valid ? kind : null, minor: value?.replace(/^-/, '') };
}

function splitAmount(cell: (index?: number) => Cell | undefined, code: Currency, mapping: FileColumnMapping) {
  const side = (index?: number) => {
    const value = cell(index);

    if (value === undefined) {
      return null;
    }

    return cellText(value) ? statementMinor(value, code, mapping) : '0';
  };
  const debit = side(mapping.debit);
  const credit = side(mapping.credit);

  if (!debit || !credit || debit.startsWith('-') || credit.startsWith('-') || (debit === '0') === (credit === '0')) {
    return { kind: null, minor: null };
  }

  return debit === '0' ? { kind: 'income' as const, minor: credit } : { kind: 'expense' as const, minor: debit };
}

export function mapImportTable(
  input: ImportTable,
  columns: FileColumnMapping,
  rowLimit = maxImportFileRows,
): ImportRow[] {
  const mapping = fileColumnMapping.parse(columns);
  const indices = [
    mapping.date,
    mapping.amount,
    mapping.kind,
    mapping.debit,
    mapping.credit,
    mapping.currency,
    mapping.note,
    mapping.reference,
  ];

  if (!input.rows.length || indices.some((index) => index !== undefined && index >= input.headers.length)) {
    throw new Error('file_mapping_invalid');
  }

  if (input.rows.length > Math.min(rowLimit, maxStatementFileRows)) {
    throw new Error('file_rows_limit');
  }

  const sheet = importSource.shape.sheet.parse(input.sourceSheet ?? input.sheet);

  return input.rows.map(({ row, cells }) => {
    const cell = (index?: number) => (index === undefined ? undefined : cells[index]);
    const code =
      mapping.fixedCurrency ?? currency.safeParse(cellText(cell(mapping.currency)).toUpperCase()).data ?? null;
    const date = statementDate(cell(mapping.date), mapping.dateFormat);
    const { kind, minor } = code ? statementAmount(cell, code, mapping) : { kind: null, minor: null };
    const amountMinor = positiveMinor.safeParse(minor).data ?? null;
    const rawReference = cellText(cell(mapping.reference));
    const reference = importSource.shape.reference.safeParse(rawReference).data;
    const note = cellText(cell(mapping.note));

    return {
      source: {
        format: input.format,
        row,
        ...(sheet && { sheet }),
        ...(reference && { reference }),
      },
      date,
      currency: code,
      kind,
      amountMinor,
      note: note.slice(0, 140),
      category: null,
      needsReview:
        !date ||
        !kind ||
        !amountMinor ||
        cells.length !== input.headers.length ||
        Boolean(rawReference && !reference) ||
        note.length > 140,
    };
  });
}
