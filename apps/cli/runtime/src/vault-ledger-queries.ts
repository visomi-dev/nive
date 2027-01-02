import {
  accountBalances,
  accountSavings,
  budgetPeriodContaining,
  budgetViewForPeriod,
  carryoverExplanation,
  comparePersonalShoppingExpense,
  dailySummary,
  distinctLedgerLabel,
  importSource,
  isSavingsDestination,
  itemHistoryStart,
  personalItemHistory,
  listGoals,
  listMovements,
  ledgerAccount,
  ledgerMovement,
  localCalendarDate,
  movementKind,
  personalMonths,
  personalSpending,
  personalToPay,
  proposeCarryovers,
  proposeGoalContributions,
  safeTerminalText,
  shoppingListsView,
  shoppingSuggestions,
  summarize,
  type Ledger,
} from '@nive/finance';

import { financeReply, type FinanceQuery } from './finance-protocol';
import { shoppingComparisonReport } from './shopping-comparison-report';
import { spendingReport } from './spending-report';
import { queryDebt } from './vault-debt-plan';

export async function queryPersonal(ledger: Ledger, query: Exclude<FinanceQuery, { query: 'import-profile' }>) {
  if (query.query === 'to-pay') {
    return financeReply.parse({
      status: 'ok',
      data: personalToPay(ledger, query.date ?? localCalendarDate()),
    });
  }

  if (query.query === 'item-history') {
    const today = localCalendarDate();

    return financeReply.parse({
      status: 'ok',
      data: { itemHistory: personalItemHistory(ledger, query.name, itemHistoryStart(today, query.months), today) },
    });
  }

  switch (query.query) {
    case 'invoice-folios':
      return financeReply.parse({ status: 'invoice_folios', invoiceFolios: findInvoiceFolios(ledger, query.folios) });
    case 'shopping-comparison': {
      const entry = ledgerMovement(ledger, query.movementId);
      const { movement, id, voided } = entry;
      const { currency } = ledgerAccount(ledger, movement.accountId);
      const shoppingComparison = shoppingComparisonReport({ ...movement, id, voided, currency }, query.rules, (rules) =>
        comparePersonalShoppingExpense(ledger, entry, currency, rules),
      );

      return financeReply.parse({ status: 'ok', data: { shoppingComparison } });
    }
    case 'transaction-source':
      return queryTransactionSource(ledger, query.movementId);
    case 'transaction-history': {
      const { movementId } = query;
      const entry = ledgerMovement(ledger, movementId);
      const revisions = [...(entry.revisions ?? [])].reverse().map((record) => transactionFacts(ledger, record));

      return financeReply.parse({
        status: 'ok',
        data: {
          movementId,
          current: transactionFacts(ledger, entry),
          revisions,
          earlierUnavailable: (entry.revision ?? 0) > revisions.length,
        },
      });
    }
    case 'spending': {
      const today = localCalendarDate();
      const month = query.month ?? today.slice(0, 7);
      const series = personalSpending(ledger);
      const currencies = [...series.keys()].filter((code) => !query.currency || code === query.currency).sort();

      return financeReply.parse({ status: 'ok', data: spendingReport(series, month, today, currencies) });
    }
    case 'months':
      return financeReply.parse({ status: 'ok', data: { months: personalMonths(ledger) } });
    default:
      return queryLedger(ledger, query);
  }
}

async function queryLedger(
  ledger: Ledger,
  query: Exclude<
    FinanceQuery,
    {
      query:
        | 'import-profile'
        | 'invoice-folios'
        | 'item-history'
        | 'transaction-source'
        | 'transaction-history'
        | 'months'
        | 'spending'
        | 'shopping-comparison'
        | 'to-pay';
    }
  >,
) {
  switch (query.query) {
    case 'accounts': {
      const balances = accountBalances(ledger, query.asOf);

      return financeReply.parse({
        status: 'ok',
        data: {
          accounts: ledger.accounts.map((account, index) => ({
            ...account,
            balanceMinor: balances[index].balanceMinor,
            ...(isSavingsDestination(account.profile) && { savings: accountSavings(ledger, account.id, query.asOf) }),
          })),
        },
      });
    }
    case 'debts':
    case 'debt-plan':
    case 'debt-plan-cancellation':
      return queryDebt(ledger, query);
    case 'goals':
    case 'goal-contributions':
      return queryGoals(ledger, query);
    case 'transactions':
      return financeReply.parse({
        status: 'ok',
        data: {
          transactions: listMovements(ledger, query.filters).map(
            ({ sources: _sources, merchantIssuer: _issuer, ...record }) => record,
          ),
        },
      });
    case 'budgets':
      return queryBudgets(ledger, query);
    case 'carryovers': {
      const proposals = await proposeCarryovers(ledger, localCalendarDate(new Date()));
      const plan = proposals.length
        ? {
            requestId: crypto.randomUUID(),
            operations: proposals.map((proposal) => ({ kind: 'apply_carryover', proposal })),
          }
        : null;

      return financeReply.parse({
        status: 'ok',
        data: { proposals: proposals.map((line) => ({ ...line, explanation: carryoverExplanation(line) })), plan },
      });
    }
    case 'summary':
      return financeReply.parse({
        status: 'ok',
        data: { summary: summarize(ledger, query.month ?? localCalendarDate(new Date()).slice(0, 7)) },
      });
    case 'daily-summary': {
      const summary = await dailySummary(ledger, localCalendarDate(new Date()));

      return financeReply.parse({
        status: 'ok',
        data: { dailySummary: summary },
      });
    }
    case 'shopping':
      return financeReply.parse({
        status: 'ok',
        data: {
          shoppingLists: shoppingListsView(ledger, localCalendarDate(new Date())),
          suggestions: shoppingSuggestions(ledger, query.prefix),
        },
      });
  }
}

export function findInvoiceFolios(ledger: Ledger, folios: readonly string[]) {
  const wanted = new Set(folios.map((folio) => folio.toLowerCase()));
  const found = new Map<string, boolean>();

  for (const { uuid } of ledger.pendingCfdi ?? []) {
    const folio = uuid.toLowerCase();

    if (wanted.has(folio)) {
      found.set(folio, false);
    }
  }

  for (const { voided, movement, sources } of ledger.movements) {
    if (voided || !sources) {
      continue;
    }

    for (const { format, reference } of sources) {
      const folio = reference?.toLowerCase();

      if (format === 'cfdi' && folio && wanted.has(folio)) {
        found.set(folio, found.get(folio) === true || movement.kind === 'expense');
      }
    }
  }

  return [...found].map(([folio, onExpense]) => ({ folio, onExpense }));
}

function queryTransactionSource(ledger: Ledger, movementId: string) {
  const { sources = [] } = ledgerMovement(ledger, movementId);

  return financeReply.parse({
    status: 'ok',
    data: {
      movementId,
      untrusted: true,
      sources: sources.map(({ format, document, sheet, row, page, reference }) =>
        importSource.parse({
          format,
          ...(document !== undefined && { document }),
          ...(sheet !== undefined && { sheet: safeTerminalText(sheet) }),
          ...(row !== undefined && { row }),
          ...(page !== undefined && { page }),
          ...(reference !== undefined && { reference: safeTerminalText(reference) }),
        }),
      ),
    },
  });
}

function transactionFacts(
  ledger: Ledger,
  entry: Pick<Ledger['movements'][number], 'movement' | 'revision' | 'category' | 'householdLink'>,
) {
  const { movement, revision = 0, category } = entry;
  const { name: account, currency } = ledgerAccount(ledger, movement.accountId);
  const { amountMinor, date, note } = movement;
  const destination =
    movement.kind === 'transfer' ? ledger.accounts.find(({ id }) => id === movement.destinationId) : undefined;
  const goals = ledger.goals ?? [];
  const goal = movement.kind === 'transfer' ? goals.find(({ id }) => id === movement.goalId) : undefined;

  return {
    revision,
    kind: movementKind(entry),
    accountName: safeTerminalText(account),
    currency,
    amountMinor,
    date,
    ...(destination && { destination: safeTerminalText(destination.name) }),
    ...(category && { category: safeTerminalText(category) }),
    ...(note && { note: safeTerminalText(note) }),
    ...(goal && { goalName: safeTerminalText(distinctLedgerLabel(goals, goal)) }),
    ...(movement.kind === 'expense' && movement.merchantId && { merchantId: movement.merchantId }),
  };
}

async function queryGoals(ledger: Ledger, query: Extract<FinanceQuery, { query: 'goals' | 'goal-contributions' }>) {
  const today = localCalendarDate();

  if (query.query === 'goals') {
    const asOf = query.asOf ?? today;

    return financeReply.parse({ status: 'ok', data: { asOf, goals: listGoals(ledger, asOf, query.currency) } });
  }

  const { query: _kind, ...goalTerms } = query;
  const { estimate, proposal } = await proposeGoalContributions(ledger, goalTerms, today);
  const plan = proposal
    ? { requestId: crypto.randomUUID(), operations: [{ kind: 'approve_goal_contributions', proposal }] }
    : null;

  return financeReply.parse({ status: 'ok', data: { goalTerms, estimate, plan } });
}

function queryBudgets(ledger: Ledger, query: Extract<FinanceQuery, { query: 'budgets' }>) {
  const today = localCalendarDate();
  const date = query.month ? `${query.month}-01` : (query.date ?? today);
  const period = budgetPeriodContaining(query.periodKind ?? 'monthly', date);

  return financeReply.parse({ status: 'ok', data: budgetViewForPeriod(ledger, period, today) });
}
