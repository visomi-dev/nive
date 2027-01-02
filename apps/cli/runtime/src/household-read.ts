import {
  compareShoppingExpense,
  describeShoppingCategory,
  expenseItemHistory,
  itemHistoryStart,
  localCalendarDate,
  safeTerminalText,
  type ShoppingExpense,
} from '@nive/finance';
import {
  dueRecurring,
  householdAccountBalances,
  householdCapacityNotices,
  householdEntriesForMonth,
  householdMonth,
  householdMonths,
  householdPurchasePlan,
  householdSpending,
  householdToPay,
  recurringExpenseDate,
} from '@nive/household';

import type { HouseholdSnapshot } from './household-ledger';
import { householdReply, type HouseholdQuery } from './household-protocol';
import { shoppingComparisonReport } from './shopping-comparison-report';
import { spendingReport } from './spending-report';

export function queryHousehold(snapshot: HouseholdSnapshot, query: HouseholdQuery) {
  const { ledger } = snapshot;
  const { currency } = ledger;

  if (query.query === 'accounts') {
    return householdReply.parse({ status: 'ok', data: { currency, accounts: householdAccountBalances(ledger) } });
  }

  if (query.query === 'item-history') {
    const today = localCalendarDate();
    const itemHistory = expenseItemHistory(ledger.expenses, query.name, itemHistoryStart(today, query.months), today);

    return householdReply.parse({ status: 'ok', data: { currency, itemHistory } });
  }

  if (query.query === 'shopping-comparison') {
    return queryShoppingComparison(ledger, query);
  }

  if (query.query === 'purchase-plan') {
    const plan = householdPurchasePlan(ledger, query.date ?? localCalendarDate());
    const purchases = plan.purchases.map((purchase) => ({
      ...purchase,
      items: purchase.items.map((item) => ({ ...item, ...describeShoppingCategory(item) })),
    }));

    return householdReply.parse({
      status: 'ok',
      data: { currency, ...plan, purchases },
    });
  }

  if (query.query === 'to-pay') {
    return householdReply.parse({
      status: 'ok',
      data: { currency, ...householdToPay(ledger, query.date ?? localCalendarDate()) },
    });
  }

  if (query.query === 'recurring-list') {
    return householdReply.parse({ status: 'ok', data: { currency, recurring: ledger.recurring ?? [] } });
  }

  if (query.query === 'months') {
    return householdReply.parse({ status: 'ok', data: { currency, months: householdMonths(ledger) } });
  }

  if (query.query === 'members') {
    return queryMembers(snapshot);
  }

  return queryHouseholdMonth(snapshot, query);
}

function queryShoppingComparison(
  ledger: HouseholdSnapshot['ledger'],
  { expenseId, rules }: Extract<HouseholdQuery, { query: 'shopping-comparison' }>,
) {
  const { currency } = ledger;
  const expense = ledger.expenses.find(({ id }) => id === expenseId);
  const entry =
    expense ??
    ledger.contributions.find(({ id }) => id === expenseId) ??
    ledger.transfers?.find(({ id }) => id === expenseId);

  if (!entry) {
    throw new Error('household_entry_unavailable');
  }

  function* history(): Iterable<ShoppingExpense> {
    for (const prior of ledger.expenses) {
      yield { ...prior, currency };
    }
  }

  const shoppingComparison = shoppingComparisonReport(
    { ...entry, currency },
    rules,
    expense && ((overrides) => compareShoppingExpense({ ...expense, currency }, history(), overrides)),
  );

  return householdReply.parse({ status: 'ok', data: { shoppingComparison } });
}

function queryHouseholdMonth(
  { ledger, active }: HouseholdSnapshot,
  query: Extract<HouseholdQuery, { query: 'month' | 'spending' | 'recurring-due' }>,
) {
  const { currency } = ledger;
  const today = localCalendarDate();
  const month = query.month ?? today.slice(0, 7);

  if (query.query === 'spending') {
    return householdReply.parse({
      status: 'ok',
      data: spendingReport(householdSpending(ledger), month, today, [currency]),
    });
  }

  if (query.query === 'recurring-due') {
    const recurring = dueRecurring(ledger, month).map((item) => ({
      ...item,
      date: recurringExpenseDate(month, item.dayOfMonth),
    }));

    return householdReply.parse({ status: 'ok', data: { month, currency, recurring } });
  }

  const totals = householdMonth(ledger, month);
  const transfers = ledger.transfers?.filter(({ date }) => date.startsWith(`${month}-`));

  return householdReply.parse({
    status: 'ok',
    data: {
      month,
      currency,
      totals: { ...totals, members: totals.members.map((member) => ({ ...member, active: active.has(member.id) })) },
      ...householdEntriesForMonth(ledger, month),
      ...(transfers?.length && { transfers }),
      ...householdCapacityNotices(ledger),
    },
  });
}

function queryMembers({ ledger, active, identity }: HouseholdSnapshot) {
  const [owner] = ledger.members;
  const self = identity?.role === 'owner' ? owner.id : identity?.self;

  if (!identity || !self || !active.has(self)) {
    throw new Error('household_participant_unavailable');
  }

  const names = new Map(ledger.members.map(({ id, name }) => [id, name]));
  const members = Array.from(active, (id) => {
    const role = id === owner.id ? 'owner' : null;

    return {
      id,
      name: safeTerminalText(names.get(id) ?? 'Household member'),
      role: id === self ? identity.role : role,
      self: id === self,
    };
  });

  return householdReply.parse({ status: 'ok', data: { members } });
}
