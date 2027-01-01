import {
  maxPersonalImportCandidates,
  type Currency,
  type ImportReconciliationRow,
  type ImportSource,
} from '@nive/finance';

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
};
export type InvoiceProposal = { invoice: BatchInvoice; candidates: InvoiceCandidate[] };

type AccountMatch = { id: string; currency: Currency; archived?: boolean };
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

export function prepareInvoiceGroups(vault: InvoiceVault, groups: RuntimeImportBatch['groups']) {
  vault.signal.throwIfAborted();

  return vault.invoke(
    vault.directory,
    {
      kind: 'prepare-import',
      batch: { requestId: crypto.randomUUID(), groups },
      expectedOwnerRfc: vault.ownerRfc,
      readOnly: true,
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
    const result = await vault.invoke(
      vault.directory,
      { kind: 'finance-read', read: { query: 'accounts' } },
      vault.signal,
    );

    if (!('data' in result) || !('accounts' in result.data)) {
      throw new Error('unavailable');
    }

    const { accounts } = result.data;

    for (const account of accounts) {
      const relevant = invoices.filter(({ row }) => row.currency === account.currency);

      if (relevant.length) {
        await matchAccount(vault, account, relevant, matches);
      }
    }

    await recognizeArchivedPending(vault, accounts, invoices, matches.saved);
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

async function matchAccount(
  vault: InvoiceVault,
  account: AccountMatch,
  invoices: BatchInvoice[],
  matches: AccountMatches,
) {
  const prepared = await prepareInvoiceGroups(vault, [invoiceGroup(account.id, invoices)]);

  if (prepared.status === 'prepared' && 'plan' in prepared) {
    collectMatches(prepared.plan, invoices, matches, account.archived === true);
  } else if (!(account.archived && prepared.status === 'needs_review')) {
    throw new Error('plan_changed');
  }

  // Archived destinations can hide classified rows. For cancelled folios, a
  // reference on a movement also distinguishes expenses from pending invoices.
  const lookup = invoices.filter(
    ({ cancelled, folio }) => cancelled || (account.archived && !matches.saved.has(folio)),
  );

  if (lookup.length) {
    await checkMovementFolios(vault, account.id, lookup, matches);
  }
}

function collectMatches(plan: RuntimeImportPlan, invoices: BatchInvoice[], matches: AccountMatches, archived: boolean) {
  const targets = new Map(plan.targets.map((target) => [target.id, target]));

  for (const entry of plan.rows) {
    const invoice = invoices[entry.position.row - 1];
    const { folio } = invoice;

    if (recognized(invoice, entry)) {
      matches.saved.add(folio);
    }

    if (archived || !mayLink(invoice)) {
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

async function recognizeArchivedPending(
  vault: InvoiceVault,
  accounts: AccountMatch[],
  invoices: BatchInvoice[],
  saved: Set<string>,
) {
  const active = new Set(accounts.filter(({ archived }) => !archived).map(({ currency }) => currency));
  const archivedOnly = new Set(accounts.map(({ currency }) => currency).filter((currency) => !active.has(currency)));

  for (const currency of archivedOnly) {
    const pending = invoices.filter(
      ({ row, folio, cancelled }) =>
        !cancelled && row.currency === currency && row.cfdi?.type === 'pending' && !saved.has(folio),
    );

    if (!pending.length) {
      continue;
    }

    // Archived destinations can suppress the pending-folio result. A provisional
    // destination makes that result visible in a read-only draft.
    const prepared = await prepareInvoiceGroups(vault, [
      {
        account: { name: 'SAT invoice review', currency, openingMinor: '0' },
        budgets: [],
        rows: pending.map(({ row }) => row),
      },
    ]);

    if (prepared.status !== 'prepared' || !('plan' in prepared)) {
      continue;
    }

    for (const entry of prepared.plan.rows) {
      const invoice = pending[entry.position.row - 1];

      if (recognized(invoice, entry)) {
        saved.add(invoice.folio);
      }
    }
  }
}

async function checkMovementFolios(
  { directory, invoke, signal }: InvoiceVault,
  accountId: string,
  invoices: BatchInvoice[],
  matches: AccountMatches,
) {
  const wanted = new Map<string, Map<string, BatchInvoice>>();

  for (const invoice of invoices) {
    const { amountMinor } = invoice.row;

    if (amountMinor) {
      const folios = wanted.get(amountMinor) ?? new Map<string, BatchInvoice>();

      folios.set(invoice.folio, invoice);
      wanted.set(amountMinor, folios);
    }
  }

  const listed = await invoke(
    directory,
    { kind: 'finance-read', read: { query: 'transactions', filters: { accountId } } },
    signal,
  );

  if (!('data' in listed) || !('transactions' in listed.data)) {
    throw new Error('unavailable');
  }

  const movements = listed.data.transactions.filter(({ voided, movement }) => !voided && movement.kind !== 'transfer');

  for (const { id, movement } of movements) {
    signal.throwIfAborted();

    if (!wanted.size) {
      break;
    }

    const folios = wanted.get(movement.amountMinor);

    if (!folios) {
      continue;
    }

    const result = await invoke(
      directory,
      { kind: 'finance-read', read: { query: 'transaction-source', movementId: id } },
      signal,
    );

    if (!('data' in result) || !('sources' in result.data)) {
      throw new Error('plan_changed');
    }

    recordMovementFolios(result.data.sources, movement.kind === 'expense', folios, matches);

    if (!folios.size) {
      wanted.delete(movement.amountMinor);
    }
  }
}

function recordMovementFolios(
  sources: readonly ImportSource[],
  expense: boolean,
  wanted: Map<string, BatchInvoice>,
  { saved, cancelledOnExpense }: AccountMatches,
) {
  for (const { format, reference } of sources) {
    const invoice = reference && wanted.get(reference.toLowerCase());

    if (format !== 'cfdi' || !invoice || (invoice.cancelled && !expense)) {
      continue;
    }

    (invoice.cancelled ? cancelledOnExpense : saved).add(invoice.folio);
    wanted.delete(invoice.folio);
  }
}

export type InvoiceBatchReview = Awaited<ReturnType<typeof matchInvoiceBatch>>;
