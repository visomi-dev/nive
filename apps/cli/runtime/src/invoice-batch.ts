import { readImportDocument } from '@nive/backend-assistant-import';
import { type Currency } from '@nive/finance';
import { z } from 'zod';

import type { RuntimeImportBatch } from './import-plan';
import { openInvoiceBatchSource } from './invoice-batch-source';
import type { CallPersonalVault } from './vault-socket';

type InvoiceRow = RuntimeImportBatch['groups'][number]['rows'][number];
type InvoiceType = 'I' | 'E' | 'N' | 'P';
type FileProblem = 'damaged' | 'withoutFolio' | 'notYours' | 'ignored' | 'cancelled' | 'repeated' | 'conflicting';

export type BatchInvoice = {
  folio: string;
  fileName: string;
  type: InvoiceType;
  date: string;
  row: InvoiceRow;
  facts: string;
  cancelled: boolean;
  bytes?: ArrayBuffer;
};

const invoiceType = z.enum(['I', 'E', 'N', 'P']);

export async function readInvoiceBatch(
  path: string,
  directory: string,
  signal: AbortSignal,
  invoke: CallPersonalVault,
  keepBytes = false,
) {
  const source = await openInvoiceBatchSource(path, signal);

  signal.throwIfAborted();
  const profile = await invoke(directory, { kind: 'finance-read', read: { query: 'import-profile' } }, signal);

  if (profile.status !== 'import_profile' || !('ownerRfc' in profile)) {
    throw new Error('unavailable');
  }

  const ownerRfc = profile.ownerRfc;

  if (!ownerRfc) {
    throw new Error('sat_owner_rfc_required');
  }

  const byFolio = new Map<string, BatchInvoice[]>();
  const problems: { fileName: string; problem: FileProblem }[] = [];
  const addProblem = (fileName: string, problem: FileProblem) => problems.push({ fileName, problem });

  for await (const file of source.documents('xml')) {
    const { fileName } = file;

    if (!('bytes' in file)) {
      addProblem(fileName, file.kind);

      continue;
    }

    const invoice = await readInvoice(fileName, file.bytes, ownerRfc, keepBytes);

    signal.throwIfAborted();

    if (typeof invoice === 'string') {
      addProblem(fileName, invoice);

      continue;
    }

    const copies = byFolio.get(invoice.folio);

    if (copies) {
      copies.push(invoice);
    } else {
      byFolio.set(invoice.folio, [invoice]);
    }
  }

  const statuses = await readStatuses(source, byFolio, addProblem, signal);
  const invoices: BatchInvoice[] = [];
  let unknownCancellation = 0;

  for (const [folio, [invoice, ...copies]] of byFolio) {
    if (copies.some(({ facts }) => facts !== invoice.facts)) {
      for (const copy of [invoice, ...copies]) {
        addProblem(copy.fileName, 'conflicting');
      }

      continue;
    }

    for (const copy of copies) {
      addProblem(copy.fileName, 'repeated');
    }

    invoice.cancelled = statuses.get(folio) === '0';

    if (invoice.cancelled) {
      addProblem(invoice.fileName, 'cancelled');
      delete invoice.bytes;
    } else if (!statuses.has(folio)) {
      unknownCancellation++;
    }

    invoices.push(invoice);
  }

  signal.throwIfAborted();
  const active = invoices.filter(({ cancelled }) => !cancelled);

  return {
    path: source.path,
    ownerRfc,
    invoices,
    problems,
    period: invoicePeriod(active),
    totals: invoiceTotals(active),
    counts: {
      invoices: active.length,
      income: active.filter(({ type, row }) => type === 'I' && row.kind === 'income').length,
      payroll: active.filter(({ type }) => type === 'N').length,
      creditNotes: active.filter(({ type }) => type === 'E').length,
      deferredPayment: active.filter(({ type, row }) => type === 'I' && row.cfdi?.type === 'pending').length,
      paymentComplements: active.filter(({ type }) => type === 'P').length,
      unknownCancellation,
      ...problemCounts(problems),
    },
  };
}

async function readInvoice(
  fileName: string,
  bytes: ArrayBuffer,
  ownerRfc: string,
  keepBytes: boolean,
): Promise<BatchInvoice | FileProblem> {
  try {
    const document = await readImportDocument('cfdi', bytes, { ownerRfc, includeCfdiDetails: true });

    return classifyInvoice(document, fileName, keepBytes ? bytes : undefined);
  } catch {
    return 'damaged';
  }
}

function classifyInvoice(
  { rows, skipped, cfdiDetails }: Awaited<ReturnType<typeof readImportDocument>>,
  fileName: string,
  bytes: ArrayBuffer | undefined,
): BatchInvoice | FileProblem {
  if (skipped) {
    return 'ignored';
  }

  const row = rows[0];
  const folio = row?.source.reference?.toLowerCase();

  if (!folio) {
    return 'withoutFolio';
  }

  if (row.cfdiNeedsOwnerRfc) {
    return 'notYours';
  }

  if (!cfdiDetails) {
    return 'damaged';
  }

  const type = invoiceType.parse(cfdiDetails.type);
  const date = z.iso.date().parse(cfdiDetails.issuedAt.slice(0, 10));

  if (type !== 'P' && (!row.date || !row.currency || !row.amountMinor)) {
    return 'damaged';
  }

  const { items: _items, itemizationIssue: _issue, ...evidence } = row;
  const facts =
    type === 'P'
      ? [date, cfdiDetails.currency, cfdiDetails.total.replace(/\.0+$/, ''), type]
      : [date, row.currency, row.amountMinor, type, row.kind, row.cfdi?.type];

  return { fileName, folio, type, date, row: evidence, facts: JSON.stringify(facts), cancelled: false, bytes };
}

async function readStatuses(
  source: Awaited<ReturnType<typeof openInvoiceBatchSource>>,
  invoices: ReadonlyMap<string, BatchInvoice[]>,
  addProblem: (fileName: string, problem: FileProblem) => unknown,
  signal: AbortSignal,
) {
  const statuses = new Map<string, '0' | '1'>();

  for await (const file of source.documents('metadata')) {
    if (!('bytes' in file)) {
      addProblem(file.fileName, file.kind);

      continue;
    }

    if (!readStatusFile(file.bytes, invoices, statuses, signal)) {
      addProblem(file.fileName, 'ignored');
    }
  }

  return statuses;
}

function readStatusFile(
  bytes: ArrayBuffer,
  invoices: ReadonlyMap<string, BatchInvoice[]>,
  statuses: Map<string, '0' | '1'>,
  signal: AbortSignal,
) {
  const text = new TextDecoder().decode(bytes);
  const firstBreak = text.indexOf('\n');
  const header = (firstBreak < 0 ? text : text.slice(0, firstBreak)).split('~');
  const columns = header.map((value) => value.trim().toLowerCase());
  const uuid = columns.indexOf('uuid');
  const state = columns.indexOf('estatus');

  if (uuid < 0 || state < 0 || columns.lastIndexOf('uuid') !== uuid || columns.lastIndexOf('estatus') !== state) {
    return false;
  }

  let offset = firstBreak < 0 ? text.length : firstBreak + 1;

  while (offset < text.length) {
    signal.throwIfAborted();
    const next = text.indexOf('\n', offset);
    const end = next < 0 ? text.length : next;
    const cells = text.slice(offset, end).split('~');
    const folio = cells[uuid]?.trim().toLowerCase();
    const status = cells[state]?.trim();

    if (invoices.has(folio) && (status === '0' || status === '1') && statuses.get(folio) !== '0') {
      // A cancellation takes precedence if the folder contains older exports too.
      statuses.set(folio, status);
    }

    offset = end + 1;
  }

  return true;
}

function problemCounts(problems: readonly { problem: FileProblem }[]) {
  const totals = { damaged: 0, withoutFolio: 0, notYours: 0, ignored: 0, cancelled: 0, repeated: 0, conflicting: 0 };

  for (const { problem } of problems) {
    totals[problem]++;
  }

  return totals;
}

function invoicePeriod(invoices: readonly BatchInvoice[]) {
  const dates = invoices.map(({ date }) => date).sort();
  const first = dates[0];
  const last = dates.at(-1);

  return first && last ? { first, last } : null;
}

function invoiceTotals(invoices: readonly BatchInvoice[]) {
  const totals = new Map<Currency, { expenseMinor: bigint; incomeMinor: bigint }>();

  for (const { type, row } of invoices) {
    const { amountMinor, currency } = row;
    const kind = row.kind ?? (type === 'N' ? 'expense' : null);

    if (type === 'P' || !currency || !amountMinor || !kind) {
      continue;
    }

    const total = totals.get(currency) ?? { expenseMinor: 0n, incomeMinor: 0n };
    // A credit note reduces the original side: a supplier's refund reduces expenses.
    const income = type === 'E' ? kind === 'expense' : kind === 'income';

    total[income ? 'incomeMinor' : 'expenseMinor'] += BigInt(amountMinor) * (type === 'E' ? -1n : 1n);
    totals.set(currency, total);
  }

  return [...totals]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, { expenseMinor, incomeMinor }]) => ({
      currency,
      expenseMinor: expenseMinor.toString(),
      incomeMinor: incomeMinor.toString(),
    }));
}

export type InvoiceBatch = Awaited<ReturnType<typeof readInvoiceBatch>>;
