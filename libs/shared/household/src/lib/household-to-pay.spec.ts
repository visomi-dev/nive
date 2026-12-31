import { expect, it } from 'vitest';

import { changeHouseholdLedger, createHouseholdLedger } from './household-ledger';
import type { PlannedPurchase } from './household-purchases';
import { householdToPay } from './household-to-pay';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const empty = createHouseholdLedger('MXN', owner);

function purchase(date: string, fields: Partial<PlannedPurchase> = {}): PlannedPurchase {
  return { id: crypto.randomUUID(), name: 'Synthetic purchase', date, archived: false, items: [], ...fields };
}

it.each([
  ['2026-12-01', '2026-12-01', '2026-12-15', '2026-12-16', '2026-12-31'],
  ['2026-12-15', '2026-12-01', '2026-12-15', '2026-12-16', '2026-12-31'],
  ['2026-12-16', '2026-12-16', '2026-12-31', '2027-01-01', '2027-01-15'],
  ['2026-12-31', '2026-12-16', '2026-12-31', '2027-01-01', '2027-01-15'],
  ['2026-02-28', '2026-02-16', '2026-02-28', '2026-03-01', '2026-03-15'],
  ['2028-02-29', '2028-02-16', '2028-02-29', '2028-03-01', '2028-03-15'],
  ['2026-04-30', '2026-04-16', '2026-04-30', '2026-05-01', '2026-05-15'],
])('covers adjacent half-months from %s', (date, start, end, nextStart, nextEnd) => {
  expect(householdToPay(empty, date)).toEqual({
    current: { period: { kind: 'biweekly', start, end }, items: [], totalMinor: '0', withoutAmount: 0 },
    next: {
      period: { kind: 'biweekly', start: nextStart, end: nextEnd },
      items: [],
      totalMinor: '0',
      withoutAmount: 0,
    },
  });
});

it('keeps late payments, orders both groups, and totals known amounts exactly across the new year', () => {
  const rent = {
    id: crypto.randomUUID(),
    description: 'Synthetic rent',
    amountMinor: '90071992547409931',
    payerId: owner.id,
    active: true,
    dayOfMonth: 20,
  };
  const internet = {
    ...rent,
    id: crypto.randomUUID(),
    description: 'Synthetic internet',
    dayOfMonth: 3,
    amountMinor: '27',
  };
  const late = purchase('2026-12-16', { name: rent.description, manualEstimateMinor: '85' });
  const zero = purchase('2026-12-30', { manualEstimateMinor: '0' });
  const unknown = purchase('2027-01-01');
  const groceries = purchase('2027-01-15', {
    items: [{ id: crypto.randomUUID(), name: 'Synthetic rice', quantity: '1.5', unitPriceMinor: '101', done: false }],
    manualEstimateMinor: '500',
  });
  const ledger = {
    ...empty,
    recurring: [internet, rent],
    plannedPurchases: [groceries, zero, purchase('2027-01-16'), late, unknown, purchase('2026-12-15')],
  };
  const { current, next } = householdToPay(ledger, '2026-12-30');

  expect(current.items).toEqual([
    { kind: 'purchase', id: late.id, name: late.name, date: late.date, amountMinor: '85' },
    {
      kind: 'recurring',
      id: rent.id,
      name: rent.description,
      date: '2026-12-20',
      month: '2026-12',
      amountMinor: rent.amountMinor,
    },
    { kind: 'purchase', id: zero.id, name: zero.name, date: zero.date, amountMinor: '0' },
  ]);
  expect(current).toMatchObject({ totalMinor: '90071992547410016', withoutAmount: 0 });
  expect(next.items).toEqual([
    { kind: 'purchase', id: unknown.id, name: unknown.name, date: unknown.date },
    {
      kind: 'recurring',
      id: internet.id,
      name: internet.description,
      date: '2027-01-03',
      month: '2027-01',
      amountMinor: '27',
    },
    { kind: 'purchase', id: groceries.id, name: groceries.name, date: groceries.date, amountMinor: '152' },
  ]);
  expect(next).toMatchObject({ totalMinor: '179', withoutAmount: 1 });
});

it('skips recorded and archived purchases, paused schedules, and saved expenses', () => {
  const recurring = {
    id: crypto.randomUUID(),
    description: 'Synthetic service',
    amountMinor: '100',
    payerId: owner.id,
    active: true,
    dayOfMonth: 4,
  };
  const expenseId = crypto.randomUUID();
  const ledger = changeHouseholdLedger(
    {
      ...empty,
      recurring: [recurring, { ...recurring, id: crypto.randomUUID(), active: false }],
      plannedPurchases: [purchase('2026-12-20', { archived: true }), purchase('2027-01-02', { expenseId })],
      expenses: [{ ...recurringExpense('2027-01-02'), id: expenseId }, recurringExpense('2026-12-31')],
    },
    { kind: 'post-recurring', recurringId: recurring.id, month: '2027-01', expenseId: crypto.randomUUID() },
  );
  const { current, next } = householdToPay(ledger, '2026-12-30');

  expect(current.items).toEqual([]);
  expect(next.items).toEqual([]);

  // A December posting leaves the January instance due.
  const posted = changeHouseholdLedger(
    { ...empty, recurring: [recurring] },
    { kind: 'post-recurring', recurringId: recurring.id, month: '2026-12', expenseId: crypto.randomUUID() },
  );

  expect(householdToPay(posted, '2026-12-30').next.items).toMatchObject([{ id: recurring.id, month: '2027-01' }]);
});

function recurringExpense(date: string) {
  return {
    id: crypto.randomUUID(),
    date,
    description: 'Synthetic saved expense',
    payerId: owner.id,
    amountMinor: '10',
  };
}
