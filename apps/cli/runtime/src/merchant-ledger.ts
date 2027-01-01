import {
  canonicalFinanceInput,
  changePersonalMerchants,
  maxMerchantRequests,
  merchantChangeNeedsApproval,
  merchantExpenseMatch,
  merchantMatcher,
  merchantPeriod,
  merchantReports,
  personalMerchantExpenses,
  requireMerchant,
  requireMerchantWrites,
  reviewLine,
  sha256,
  type Ledger,
  type Merchant,
  type MerchantExpense,
} from '@nive/finance';
import { changeHouseholdMerchants, householdMerchantExpenses, type HouseholdLedger } from '@nive/household';

import { financeInput } from './finance-errors';
import { merchantReply, type MerchantCommand, type MerchantRead } from './merchant-protocol';
import type { Approve } from './vault-protocol';

type MerchantLedger = Ledger | HouseholdLedger;
const pageSize = 100;
const expensesFor = (ledger: MerchantLedger) =>
  'movements' in ledger ? personalMerchantExpenses(ledger) : householdMerchantExpenses(ledger);

function viewMerchant({ identifications, ...row }: Merchant, includeIdentificationNumbers = false) {
  return {
    ...row,
    ...(identifications && {
      identifications: identifications.map(({ number, ...id }) => ({
        ...id,
        ...(includeIdentificationNumbers && { number }),
      })),
    }),
  };
}

function visibleExpense({ id, date, label, currency, amountMinor, voided }: MerchantExpense) {
  return { id, date, label, currency, amountMinor, voided };
}

function queryMerchants(ledger: MerchantLedger, query: MerchantRead) {
  const { from, to } = financeInput(merchantPeriod, { from: query.from, to: query.to });
  const { currency, offset = 0 } = query;
  const expenses = expensesFor(ledger).filter(
    (entry) => (!currency || entry.currency === currency) && (!from || entry.date >= from) && (!to || entry.date <= to),
  );
  const merchants = ledger.merchants ?? [];

  if (query.query === 'list') {
    const totals = merchantReports(expenses).map(({ months: _months, items: _items, ...summary }) => summary);
    const byId = new Map<string | null, typeof totals>();

    for (const summary of totals) {
      const group = byId.get(summary.merchantId) ?? [];

      group.push(summary);
      byId.set(summary.merchantId, group);
    }

    return {
      status: 'merchants',
      merchants: merchants
        .filter((row) => query.includeArchived === true || !row.archived)
        .map((row) => ({ ...viewMerchant(row), totals: byId.get(row.id) ?? [] })),
      noMerchant: byId.get(null) ?? [],
    };
  }

  expenses.sort((left, right) => {
    const dates = right.date.localeCompare(left.date);

    return dates === 0 ? left.id.localeCompare(right.id) : dates;
  });

  if (query.query === 'show') {
    const row = requireMerchant(merchants, query.merchantId);
    const linked = expenses.filter(({ merchantId }) => merchantId === row.id);

    return {
      status: 'merchant',
      merchant: viewMerchant(row, query.includeIdentificationNumbers),
      totals: merchantReports(linked),
      expenses: linked.slice(offset, offset + pageSize).map(visibleExpense),
      ...(offset + pageSize < linked.length && { nextOffset: offset + pageSize }),
    };
  }

  const match = merchantMatcher(merchants);
  const names = new Map(merchants.map(({ id, name }) => [id, name]));
  const suggestions = [];

  for (const entry of expenses) {
    if (entry.voided || entry.merchantId !== undefined) {
      continue;
    }

    const { automatic, suggestions: possible } = merchantExpenseMatch(match, entry.label, entry.issuer);
    const matches = automatic ? [{ merchantId: automatic, reason: 'unique_identification' }] : possible;

    if (matches.length) {
      suggestions.push({
        ...visibleExpense(entry),
        matches: matches.map((candidate) => ({ ...candidate, name: names.get(candidate.merchantId) })),
      });
    }
  }

  return {
    status: 'merchant_suggestions',
    suggestions: suggestions.slice(offset, offset + pageSize),
    ...(offset + pageSize < suggestions.length && { nextOffset: offset + pageSize }),
  };
}

function reviewLines(ledger: MerchantLedger, change: Extract<MerchantCommand, { kind: 'merchant-write' }>['change']) {
  if (change.kind === 'merge') {
    const source = requireMerchant(ledger.merchants, change.merchantId);
    const target = requireMerchant(ledger.merchants, change.intoMerchantId, true);
    const expenses = expensesFor(ledger).filter(({ merchantId }) => merchantId === source.id);

    return [
      reviewLine({ merge: source.name, into: target.name, expenseLinks: expenses.length }),
      ...merchantReports(expenses).map(({ currency, amountMinor, purchases }) =>
        reviewLine({ currency, amountMinor, purchases }),
      ),
    ];
  }

  if (change.kind === 'link') {
    const expenses = new Map(expensesFor(ledger).map((expense) => [expense.id, expense]));

    return change.links.map(({ expenseId, merchantId }) => {
      const expense = expenses.get(expenseId);

      return reviewLine({
        expense: expenseId,
        date: expense?.date,
        currency: expense?.currency,
        amountMinor: expense?.amountMinor,
        merchant: merchantId ? requireMerchant(ledger.merchants, merchantId).name : null,
      });
    });
  }

  if (change.kind === 'add') {
    return [reviewLine({ add: change.value.name })];
  }

  return [reviewLine({ action: change.kind, merchant: requireMerchant(ledger.merchants, change.merchantId).name })];
}

function resultMerchantId(change: Extract<MerchantCommand, { kind: 'merchant-write' }>['change'], requestId: string) {
  switch (change.kind) {
    case 'add':
      return requestId;
    case 'merge':
      return change.intoMerchantId;
    case 'link':
      return undefined;
    default:
      return change.merchantId;
  }
}

export async function runMerchantLedger(
  command: MerchantCommand,
  {
    ledger,
    revision,
    save,
  }: { ledger: MerchantLedger; revision: number; save: (updated: MerchantLedger) => Promise<void> },
  signal: AbortSignal,
  approve?: Approve,
) {
  if (command.kind === 'merchant-read') {
    return merchantReply.parse(queryMerchants(ledger, command.read));
  }

  requireMerchantWrites();
  const { change, requestId } = command;
  const digest = await sha256(canonicalFinanceInput(change));
  const history = ledger.merchantRequests ?? [];
  const prior = history.find((row) => row.requestId === requestId);
  const merchantId = resultMerchantId(change, requestId);

  if (prior) {
    if (prior.digest !== digest) {
      throw new Error('merchant_conflict');
    }

    return merchantReply.parse({ status: 'merchant_already_applied', merchantId });
  }

  const changed =
    'movements' in ledger
      ? changePersonalMerchants(ledger, change, requestId)
      : changeHouseholdMerchants(ledger, change, requestId);

  if (command.requireApproval || merchantChangeNeedsApproval(change)) {
    const approvalDigest = await sha256(canonicalFinanceInput({ digest, revision, requestId }));
    const result = await approve?.(approvalDigest, signal, undefined, reviewLines(ledger, change));

    signal.throwIfAborted();

    if (!result) {
      return merchantReply.parse({ status: 'merchant_declined' });
    }

    if (result !== approvalDigest) {
      throw new Error('plan_changed');
    }
  }

  if (changed.merchants?.length) {
    await save({ ...changed, merchantRequests: [...history, { requestId, digest }].slice(-maxMerchantRequests) });
  }

  return merchantReply.parse({ status: 'merchant_saved', merchantId });
}
