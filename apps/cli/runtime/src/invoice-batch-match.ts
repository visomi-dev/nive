import { maxPersonalImportCandidates, type ImportReconciliationRow } from '@nive/finance';

import type { RuntimeImportBatch, RuntimeImportPlan } from './import-plan';
import type { BatchInvoice, InvoiceBatch } from './invoice-batch';
import type { CallPersonalVault } from './vault-socket';

export type InvoiceVault = { directory: string; signal: AbortSignal; invoke: CallPersonalVault; ownerRfc: string };
export type InvoiceCandidate = {
  id: string;
  accountId: string;
  accountName: string;
  date: string;
  amountMinor: string;
  note: string;
  hasInvoice: boolean;
  bankReferences?: string[];
};
export type InvoiceProposal = { invoice: BatchInvoice; candidates: InvoiceCandidate[] };

type AccountMatches = {
  saved: Set<string>;
  cancelledOnExpense: Set<string>;
  tooMany: Set<string>;
  byFolio: Map<string, InvoiceCandidate[]>;
};

const dayMs = 86_400_000;

export function invoiceGroup(
  accountId: string,
  invoices: readonly BatchInvoice[],
): RuntimeImportBatch['groups'][number] {
  return { account: { id: accountId }, budgets: [], rows: invoices.map(({ row }) => row) };
}

export function prepareInvoiceGroups(
  vault: InvoiceVault,
  groups: RuntimeImportBatch['groups'],
  options?: { rejectRecordedCfdi: true },
) {
  vault.signal.throwIfAborted();

  return vault.invoke(
    vault.directory,
    {
      kind: 'prepare-import',
      batch: { requestId: crypto.randomUUID(), groups },
      expectedOwnerRfc: vault.ownerRfc,
      readOnly: true,
      ...options,
    },
    vault.signal,
  );
}

export function invoiceCandidate(
  plan: RuntimeImportPlan,
  { position, allowedChoices, candidateIds }: ImportReconciliationRow,
  id: string,
  target: RuntimeImportPlan['targets'][number] | undefined,
): InvoiceCandidate | undefined {
  const account = plan.accounts[position.group - 1];
  const row = plan.batch.groups[position.group - 1].rows[position.row - 1];

  if (!account || !target || !allowedChoices.includes('link') || !candidateIds.includes(id) || !row.amountMinor) {
    return undefined;
  }

  return {
    id,
    accountId: account.id,
    accountName: account.name,
    date: target.date,
    // For standalone invoices, the classifier only offers expenses with the exact row amount.
    amountMinor: target.amountMinor ?? row.amountMinor,
    note: target.note,
    hasInvoice: Boolean(target.cfdiReferences?.length),
    ...(target.bankReferences?.length && { bankReferences: target.bankReferences }),
  };
}

function recognized(invoice: BatchInvoice, entry: ImportReconciliationRow) {
  if (entry.reason === 'replay') {
    const outcome = entry.recordedOutcome?.outcome;

    // The same file can replay a pending receipt before the folio check runs.
    return outcome === 'link' || outcome === 'post' || outcome === 'pending';
  }

  return (
    invoice.type !== 'P' && (entry.reason === 'recorded_cfdi_reference' || entry.reason === 'cfdi_items_available')
  );
}

function mayLink({ type, row, cancelled }: BatchInvoice) {
  return !cancelled && type === 'I' && row.kind === 'expense' && row.cfdi?.type === 'standalone';
}

function invoiceDateDistance(invoice: BatchInvoice, target: InvoiceCandidate) {
  return (Date.parse(target.date) - Date.parse(invoice.date)) / dayMs;
}

function inDateWindow(invoice: BatchInvoice, target: InvoiceCandidate) {
  const days = invoiceDateDistance(invoice, target);

  return days >= -35 && days <= 7;
}

export async function matchInvoiceBatch(batch: InvoiceBatch, vault: InvoiceVault) {
  const { invoices } = batch;
  const matches: AccountMatches = {
    saved: new Set(),
    cancelledOnExpense: new Set(),
    tooMany: new Set(),
    byFolio: new Map(),
  };

  if (invoices.length) {
    await collectRecordedFolios(vault, invoices, matches);

    await matchAccounts(
      vault,
      invoices.filter(({ cancelled, folio }) => !cancelled && !matches.saved.has(folio)),
      matches,
    );
  }

  const { saved, cancelledOnExpense, tooMany, byFolio } = matches;
  const proposals = invoices.flatMap((invoice): InvoiceProposal[] => {
    const { folio } = invoice;
    const candidates = byFolio.get(folio) ?? [];

    if (saved.has(folio)) {
      tooMany.delete(folio);

      return [];
    }

    if (candidates.length > maxPersonalImportCandidates) {
      tooMany.add(folio);
    }

    if (!candidates.length || tooMany.has(folio)) {
      return [];
    }

    candidates.sort(
      (a, b) =>
        Math.abs(invoiceDateDistance(invoice, a)) - Math.abs(invoiceDateDistance(invoice, b)) ||
        a.id.localeCompare(b.id),
    );

    return [{ invoice, candidates }];
  });
  const counts = {
    ...batch.counts,
    alreadySaved: invoices.filter(({ folio, cancelled }) => !cancelled && saved.has(folio)).length,
    cancelledAlreadySaved: cancelledOnExpense.size,
    tooManyMatches: tooMany.size,
  };

  return { ...batch, counts, proposals };
}

function collectMatches(plan: RuntimeImportPlan, invoices: BatchInvoice[], matches: AccountMatches) {
  const targets = new Map(plan.targets.map((target) => [target.id, target]));

  for (const entry of plan.rows) {
    const invoice = invoices[entry.position.row - 1];
    const { folio } = invoice;

    if (recognized(invoice, entry)) {
      matches.saved.add(folio);
    }

    if (!mayLink(invoice)) {
      continue;
    }

    if (entry.reason === 'too_many_matches') {
      matches.tooMany.add(folio);

      continue;
    }

    const candidates = entry.candidateIds
      .map((id) => invoiceCandidate(plan, entry, id, targets.get(id)))
      .filter((candidate) => candidate !== undefined)
      .filter((candidate) => inDateWindow(invoice, candidate));

    if (candidates.length) {
      matches.byFolio.set(folio, [...(matches.byFolio.get(folio) ?? []), ...candidates]);
    }
  }
}

async function collectRecordedFolios(
  { directory, invoke, signal }: InvoiceVault,
  invoices: BatchInvoice[],
  { saved, cancelledOnExpense }: AccountMatches,
) {
  const byFolio = new Map(invoices.map((invoice) => [invoice.folio, invoice]));
  const result = await invoke(
    directory,
    { kind: 'finance-read', read: { query: 'invoice-folios', folios: [...byFolio.keys()] } },
    signal,
  );

  if (result.status !== 'invoice_folios' || !('invoiceFolios' in result)) {
    throw new Error('unavailable');
  }

  for (const { folio, onExpense } of result.invoiceFolios) {
    const invoice = byFolio.get(folio);

    if (!invoice) {
      continue;
    }

    if (invoice.cancelled && onExpense) {
      cancelledOnExpense.add(folio);
    } else if (!invoice.cancelled && invoice.type !== 'P') {
      saved.add(folio);
    }
  }
}

async function matchAccounts(vault: InvoiceVault, invoices: BatchInvoice[], matches: AccountMatches) {
  if (!invoices.length) {
    return;
  }

  const result = await vault.invoke(
    vault.directory,
    { kind: 'finance-read', read: { query: 'accounts' } },
    vault.signal,
  );

  if (!('data' in result) || !('accounts' in result.data)) {
    throw new Error('unavailable');
  }

  for (const { id, currency, archived } of result.data.accounts) {
    if (archived) {
      continue;
    }

    const relevant = invoices.filter(({ row }) => row.currency === currency);

    if (!relevant.length) {
      continue;
    }

    const prepared = await prepareInvoiceGroups(vault, [invoiceGroup(id, relevant)]);

    if (prepared.status !== 'prepared' || !('plan' in prepared)) {
      throw new Error('plan_changed');
    }

    collectMatches(prepared.plan, relevant, matches);
  }
}

export type InvoiceBatchReview = Awaited<ReturnType<typeof matchInvoiceBatch>>;
