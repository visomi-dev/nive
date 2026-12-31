import {
  accountBalances,
  accountSavings,
  budgetPeriodContaining,
  budgetViewForPeriod,
  carryoverExplanation,
  dailySummary,
  isSavingsDestination,
  itemHistoryStart,
  personalItemHistory,
  listGoals,
  listMovements,
  localCalendarDate,
  personalToPay,
  proposeCarryovers,
  proposeGoalContributions,
  shoppingListsView,
  shoppingSuggestions,
  summarize,
  type Ledger,
} from '@nive/finance';

import { financeReply, type FinanceQuery } from './finance-protocol';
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

  return queryLedger(ledger, query);
}

async function queryLedger(
  ledger: Ledger,
  query: Exclude<FinanceQuery, { query: 'import-profile' | 'item-history' | 'to-pay' }>,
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
          transactions: listMovements(ledger, query.filters).map(({ sources: _sources, ...record }) => record),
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
