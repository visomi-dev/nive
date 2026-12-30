import { compareSpending, spendingGroups } from '@nive/finance';
import { expect, it } from 'vitest';

import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from './household-ledger';
import { householdMonths, householdSpending } from './household-months';

const owner = { id: '07f80f3c-c471-4600-98c5-6b025af337b1', name: 'Sample owner' };
const id = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

it('matches the months list with posted recurring, future-dated, ungrouped and voided expenses', () => {
  const base = createHouseholdLedger('MXN', owner);
  const ledger: HouseholdLedger = {
    ...base,
    expenses: [
      { id: id(1), date: '2026-05-27', payerId: owner.id, description: 'Food', group: 'Groceries', amountMinor: '150' },
      { id: id(2), date: '2026-06-02', payerId: owner.id, description: 'Other', amountMinor: '9007199254740993' },
      { id: id(3), date: '2026-06-02', payerId: owner.id, description: 'Void', amountMinor: '4', voided: true },
    ],
    contributions: [{ id: id(4), date: '2026-03-01', memberId: owner.id, note: 'Put in', amountMinor: '20' }],
    recurring: [
      { id: id(5), payerId: owner.id, description: 'Rent', amountMinor: '500', dayOfMonth: 1, active: true },
      { id: id(6), payerId: owner.id, description: 'Internet', amountMinor: '60', dayOfMonth: 1, active: true },
    ],
  };
  const posted = changeHouseholdLedger(ledger, {
    kind: 'post-recurring',
    recurringId: id(5),
    month: '2026-05',
    expenseId: id(7),
  });
  const months = householdSpending(posted).get('MXN')!;

  expect(months.size).toBe(2);
  for (const { month, spentMinor } of householdMonths(posted)) {
    expect(months.get(month)?.total ?? 0n).toBe(BigInt(spentMinor));
    expect([...spendingGroups(months.get(month)).values()].reduce((sum, amount) => sum + amount, 0n)).toBe(
      BigInt(spentMinor),
    );
  }
  expect(compareSpending(months, '2026-06', '2026-06-10')).toMatchObject({
    total: 9007199254740993n,
    previousTotal: 500n,
    groups: [{ name: undefined, amount: 9007199254740993n, difference: 9007199254740493n }],
  });
  expect(householdSpending(base).size).toBe(0);
});
