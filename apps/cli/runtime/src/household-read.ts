import { expenseItemHistory, itemHistoryStart, localCalendarDate } from '@nive/finance';
import {
  dueRecurring,
  householdAccountBalances,
  householdCapacityNotices,
  householdEntriesForMonth,
  householdMonth,
  householdPurchasePlan,
  householdToPay,
  recurringExpenseDate,
} from '@nive/household';

import type { HouseholdSnapshot } from './household-ledger';
import { householdReply, type HouseholdQuery } from './household-protocol';

export function queryHousehold({ ledger, active }: HouseholdSnapshot, query: HouseholdQuery) {
  const { currency } = ledger;

  if (query.query === 'accounts') {
    return householdReply.parse({ status: 'ok', data: { currency, accounts: householdAccountBalances(ledger) } });
  }

  if (query.query === 'item-history') {
    const today = localCalendarDate();
    const itemHistory = expenseItemHistory(ledger.expenses, query.name, itemHistoryStart(today, query.months), today);

    return householdReply.parse({ status: 'ok', data: { currency, itemHistory } });
  }

  if (query.query === 'purchase-plan') {
    return householdReply.parse({
      status: 'ok',
      data: { currency, ...householdPurchasePlan(ledger, query.date ?? localCalendarDate()) },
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

  const month = query.month ?? localCalendarDate(new Date()).slice(0, 7);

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
