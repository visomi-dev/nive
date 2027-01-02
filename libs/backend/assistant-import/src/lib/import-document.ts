import {
  type csvDelimiter,
  type FileColumnMapping,
  type importFileFormat,
  type ImportRow,
  mapImportTable,
  maxImportFileBytes,
  maxStatementFileRows,
  previewImportTable,
  readImportCfdi,
  readImportCsv,
  readImportWorkbook,
  sha256,
} from '@nive/finance';
import { DOMParser } from '@xmldom/xmldom';
import type { z } from 'zod';

export type ImportDocumentFormat = ReturnType<typeof importFileFormat>;

type Delimiter = z.infer<typeof csvDelimiter>;
type ReadOptions = {
  delimiter?: Delimiter;
  sheet?: string;
  mapping?: FileColumnMapping;
  ownerRfc?: string | null;
  includeCfdiDetails?: boolean;
};
type CfdiDetails = { type: string; issuedAt: string; currency: string; total: string };
type ParsedRows = { rows: ImportRow[]; skipped: number; clippedDescription?: true; cfdiDetails?: CfdiDetails };

function checkSize(bytes: ArrayBuffer) {
  if (bytes.byteLength > maxImportFileBytes) {
    throw new Error('file_read_invalid');
  }
}

function decode(bytes: ArrayBuffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('file_encoding_invalid');
  }
}

function parseXml(text: string) {
  try {
    // The shared parser consumes only the standard DOM subset implemented by both parsers.
    return new DOMParser({
      onError: () => {
        throw new Error('file_xml_invalid');
      },
    }).parseFromString(text, 'application/xml');
  } catch {
    throw new Error('file_xml_invalid');
  }
}

async function readTables(format: 'csv' | 'xlsx', bytes: ArrayBuffer, delimiter?: Delimiter) {
  if (format === 'csv') {
    try {
      return [readImportCsv(decode(bytes), delimiter, maxStatementFileRows)];
    } catch (error) {
      if (error instanceof Error && error.message === 'file_rows_limit') {
        throw new Error('statement_rows_limit', { cause: error });
      }

      throw error;
    }
  }

  try {
    const tables = await readImportWorkbook(bytes, maxStatementFileRows);

    return tables;
  } catch {
    throw new Error('file_table_invalid');
  }
}

export async function previewImportDocument(format: ImportDocumentFormat, bytes: ArrayBuffer, delimiter?: Delimiter) {
  checkSize(bytes);

  if (format === 'cfdi') {
    const { rows, skipped } = readImportCfdi(decode(bytes), parseXml);

    return { format, rowCount: rows.length, skipped };
  }

  const tables = await readTables(format, bytes, delimiter);

  return { format, tables: tables.map(previewImportTable) };
}

async function readRows(format: ImportDocumentFormat, bytes: ArrayBuffer, options: ReadOptions): Promise<ParsedRows> {
  if (format === 'cfdi') {
    let cfdiDetails: CfdiDetails | undefined;
    const parsed = readImportCfdi(
      decode(bytes),
      (text) => {
        const document = parseXml(text);
        const root = document.documentElement;

        if (options.includeCfdiDetails && root) {
          const attribute = (name: string) => {
            const value = root.getAttribute(name);

            return (value === '' ? null : value) ?? root.getAttribute(name[0].toLowerCase() + name.slice(1)) ?? '';
          };

          cfdiDetails = {
            type: attribute('TipoDeComprobante'),
            issuedAt: attribute('Fecha'),
            currency: attribute('Moneda'),
            total: attribute('Total'),
          };
        }

        return document;
      },
      options.ownerRfc,
    );

    return { ...parsed, ...(cfdiDetails && { cfdiDetails }) };
  }

  const { delimiter, sheet, mapping } = options;

  if (!mapping) {
    throw new Error('file_mapping_invalid');
  }

  const available = await readTables(format, bytes, delimiter);
  const tables = available.filter((table) => !sheet || sheet === table.sheet);

  if (tables.length !== 1) {
    throw new Error('file_sheet_required');
  }

  return { rows: mapImportTable(tables[0], mapping, maxStatementFileRows), skipped: 0 };
}

export async function readImportDocument(format: ImportDocumentFormat, bytes: ArrayBuffer, options: ReadOptions) {
  checkSize(bytes);

  const digest = await sha256(bytes);
  const { rows, skipped, clippedDescription, cfdiDetails } = await readRows(format, bytes, options);

  return {
    format,
    digest,
    skipped,
    ...(clippedDescription && { clippedDescription }),
    ...(cfdiDetails && { cfdiDetails }),
    rows: rows.map((row) => ({
      ...row,
      file: {
        digest,
        position: { row: row.source.row ?? 1, ...(row.source.sheet && { sheet: row.source.sheet }) },
      },
    })),
  };
}
