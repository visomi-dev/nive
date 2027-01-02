import {
  currency as currencyCode,
  importGroup,
  importPlanPosition,
  maxImportFileBytes,
  maxImportFileRows,
  readImportCfdi,
  sha256,
  type ImportRow,
} from '@nive/finance';

import { readImportError } from './local-import-errors';

// A finance import supports eight groups, with a separate account possible for each invoice.
export const maxInvoiceGroups = importPlanPosition.shape.group.maxValue!;

export function parseCfdiXml(text: string): Document {
  const document = new DOMParser().parseFromString(text, 'application/xml');
  const root = document.documentElement?.localName;

  if (root === 'parsererror' || (root === 'html' && document.getElementsByTagName('parsererror').length)) {
    throw new Error('file_xml_invalid');
  }

  return document;
}

const invoiceTooLarge = $localize`:@@importInvoiceTooLarge:Over 5 MB.`;
const notInvoice = $localize`:@@importNotInvoice:This file isn’t an invoice XML.`;
const damaged = $localize`:@@importInvoiceDamaged:We couldn’t read this XML.`;
const unsupportedCurrency = $localize`:@@importInvoiceCurrencyUnsupported:This invoice uses a currency Nive doesn’t support.`;
const noMovement = $localize`:@@importInvoiceNoMovement:This invoice has no movement to add.`;
const repeated = $localize`:@@importInvoiceRepeated:You already selected this invoice.`;
const conflicting = $localize`:@@importInvoiceConflict:Another file has this folio with different details.`;

export type InvoiceNotice = { fileName: string; message: string };
type InvoiceFile = { fileName: string; rows: ImportRow[]; digest: string; facts: string };

export function checkInvoiceSelection(files: readonly File[]): void {
  if (files.some(({ name }) => /\.(csv|xlsx)$/i.test(name))) {
    throw new Error(
      files.some(({ name }) => /\.xml$/i.test(name)) ? 'file_mixed_selection' : 'file_statement_selection',
    );
  }

  if (files.length > maxInvoiceGroups) {
    throw new Error('file_invoice_count');
  }

  const bytes = files.reduce(
    (total, { name, size }) => total + (/\.xml$/i.test(name) && size <= maxImportFileBytes ? size : 0),
    0,
  );

  if (bytes > maxImportFileBytes) {
    throw new Error('file_invoice_bytes');
  }
}

async function readInvoice(file: File, rfc: string): Promise<InvoiceFile | string> {
  if (!/\.xml$/i.test(file.name)) {
    return notInvoice;
  }

  if (file.size > maxImportFileBytes) {
    return invoiceTooLarge;
  }

  try {
    const buffer = await file.arrayBuffer();
    let type = '';
    let code = '';
    const { rows, skipped } = readImportCfdi(
      new TextDecoder('utf-8', { fatal: true }).decode(buffer),
      (xml) => {
        const document = parseCfdiXml(xml);
        const root = document.documentElement;

        type = [root?.getAttribute('TipoDeComprobante'), root?.getAttribute('tipoDeComprobante')].find(Boolean) ?? '';
        code = [root?.getAttribute('Moneda'), root?.getAttribute('moneda')].find(Boolean) ?? '';

        return document;
      },
      rfc,
    );

    if (skipped || (type === 'N' && rows.every((row) => !row.kind && !row.cfdiNeedsOwnerRfc))) {
      return noMovement;
    }

    if (type !== 'P' && code && !currencyCode.safeParse(code).success) {
      return unsupportedCurrency;
    }

    if (!importGroup.shape.rows.safeParse(rows).success) {
      return damaged;
    }

    const facts = JSON.stringify([
      type,
      rows.map(({ currency, amountMinor, date, kind, cfdi }) => [
        date,
        currency,
        amountMinor,
        kind,
        cfdi?.type,
        cfdi?.type === 'payment' ? cfdi.allocations : undefined,
      ]),
    ]);

    const digest = await sha256(buffer);

    return { fileName: file.name, rows, digest, facts };
  } catch (error) {
    const { code, message } = readImportError(error);

    if (code === 'file_cfdi_allocations_limit') {
      return message;
    }

    return code === 'file_cfdi_invalid' ? notInvoice : damaged;
  }
}

type InvoiceRead = { fileName: string; result: InvoiceFile | string };

function uniqueInvoices(results: readonly InvoiceRead[]) {
  const factsByFolio = new Map<string, string>();
  const conflicts = new Set<string>();

  for (const { result } of results) {
    if (typeof result === 'string') {
      continue;
    }

    const folio = result.rows[0].source.reference?.toLowerCase();

    if (!folio) {
      continue;
    }

    const facts = factsByFolio.get(folio);

    if (facts !== undefined && facts !== result.facts) {
      conflicts.add(folio);
    }

    factsByFolio.set(folio, result.facts);
  }

  const seen = new Set<string>();
  const notices: InvoiceNotice[] = [];
  const accepted: InvoiceFile[] = [];

  for (const { fileName, result } of results) {
    if (typeof result === 'string') {
      notices.push({ fileName, message: result });

      continue;
    }

    const folio = result.rows[0].source.reference?.toLowerCase();
    const key = folio ?? result.digest;

    if (folio && conflicts.has(folio)) {
      notices.push({ fileName, message: conflicting });
    } else if (seen.has(key)) {
      notices.push({ fileName, message: repeated });
    } else {
      accepted.push(result);
      seen.add(key);
    }
  }

  return { accepted, notices };
}

export async function readInvoiceSelection(files: readonly File[], rfc: string, current: () => boolean) {
  const results: InvoiceRead[] = [];

  for (const file of files) {
    const result = await readInvoice(file, rfc);

    if (!current()) {
      return;
    }

    results.push({ fileName: file.name, result });
  }

  const { accepted, notices } = uniqueInvoices(results);

  if (accepted.reduce((total, { rows }) => total + rows.length, 0) > maxImportFileRows) {
    throw new Error('file_invoice_count');
  }

  // A payment complement can contain payments in different currencies.
  const groups = accepted.flatMap(({ fileName, digest, rows }) => {
    const parts: { fileName: string; digest: string; rows: ImportRow[] }[] = [];

    for (const row of rows) {
      const last = parts.at(-1);

      if (last?.rows[0].currency === row.currency) {
        last.rows.push(row);
      } else {
        parts.push({ fileName, digest, rows: [row] });
      }
    }

    return parts;
  });

  return { groups, notices };
}
