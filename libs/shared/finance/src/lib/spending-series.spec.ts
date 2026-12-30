import { describe, expect, it } from 'vitest';

import { addAccount, emptyLedger, type Ledger } from './ledger';
import { personalMonths, personalSpending } from './ledger-queries';
import { compareSpending, spendingGroups, spendingMonthSeries, spendingSeries } from './spending-series';

const cash = '10000000-0000-4000-8000-000000000001';
const dollars = '10000000-0000-4000-8000-000000000002';
const id = (index: number) => `10000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`;
const expense = (index: number, date: string, amountMinor: string, accountId = cash) => ({
  id: id(index),
  movement: { kind: 'expense' as const, date, amountMinor, accountId, note: '' },
});
const accounts = () =>
  addAccount(addAccount(emptyLedger(), cash, { name: 'Cash', currency: 'MXN', openingMinor: '0' }), dollars, {
    name: 'Dollars',
    currency: 'USD',
    openingMinor: '0',
  });

describe('spending series', () => {
  it('fills calendar gaps across a year boundary', () => {
    const series = personalSpending({
      ...accounts(),
      movements: [expense(0, '2025-12-15', '100'), expense(1, '2026-02-15', '200')],
    });

    expect(spendingMonthSeries(series.get('MXN')!, '2026-03', 4)).toEqual([
      { month: '2025-12', total: 100n },
      { month: '2026-01', total: 0n },
      { month: '2026-02', total: 200n },
      { month: '2026-03', total: 0n },
    ]);
  });

  it.each([
    ['2025-03-31', '2025-02', 28],
    ['2025-05-31', '2025-04', 30],
    ['2024-03-31', '2024-02', 29],
  ])('clamps the previous month when today is %s', (today, previous, lastDay) => {
    const months = personalSpending({
      ...accounts(),
      movements: [expense(0, `${previous}-${lastDay}`, '120'), expense(1, today, '100')],
    }).get('MXN')!;

    expect(compareSpending(months, today.slice(0, 7), today)).toMatchObject({
      previous,
      throughDay: lastDay,
      total: 100n,
      previousTotal: 120n,
      difference: -20n,
    });
  });

  it('uses the full selected month with only comparable days in the previous month', () => {
    const months = personalSpending({
      ...accounts(),
      movements: [
        { ...expense(0, '2026-04-10', '100'), category: 'Books' },
        { ...expense(1, '2026-04-11', '900'), category: 'Travel' },
        { ...expense(2, '2026-05-30', '150'), category: 'Food' },
      ],
    }).get('MXN')!;

    expect(compareSpending(months, '2026-05', '2026-05-10')).toMatchObject({
      throughDay: 10,
      total: 150n,
      previousTotal: 100n,
      difference: 50n,
      groups: [
        { name: 'Food', amount: 150n, previousAmount: 0n, difference: 150n, present: true },
        { name: 'Books', amount: 0n, previousAmount: 100n, difference: -100n, present: false },
      ],
    });
    expect(compareSpending(months, '2026-05', '2026-06-01').previousTotal).toBe(1000n);
  });

  it('uses exact category splits and keeps voids, transfers and currencies separate', () => {
    const milk = { name: 'Milk', quantity: '1', amountMinor: '250', category: 'Groceries' };
    const parent = expense(0, '2026-05-01', '9007199254740995');
    const link = { tenantId: id(20), scopeId: id(21), entryId: id(22), kind: 'expense' as const };
    const ledger: Ledger = {
      ...accounts(),
      movements: [
        { ...parent, movement: { ...parent.movement, items: [milk] }, category: 'Other' },
        expense(1, '2026-05-01', '1000'),
        expense(2, '2026-05-01', '200', dollars),
        { ...expense(3, '2026-05-01', '80'), householdLink: link },
        { ...expense(4, '2026-05-01', '40'), householdLink: link, voided: true },
        { ...expense(5, '2026-05-01', '160'), voided: true },
        { ...expense(6, '2026-05-01', '320'), householdLink: { ...link, kind: 'contribution' } },
        {
          id: id(7),
          movement: { ...expense(7, '2026-05-01', '640').movement, kind: 'transfer', destinationId: dollars },
        },
      ],
    };
    const series = personalSpending(ledger);
    const mxn = series.get('MXN')!.get('2026-05')!;

    expect(mxn.shared).toBe(80n);
    expect([...spendingGroups(mxn)]).toEqual([
      ['Other', 9007199254740745n],
      ['Groceries', 250n],
      [undefined, 1000n],
    ]);
    for (const { month, totals } of personalMonths(ledger)) {
      for (const { currency, minor } of totals) {
        const value = series.get(currency)?.get(month);

        expect(value?.total ?? 0n).toBe(BigInt(minor));
        expect([...spendingGroups(value).values()].reduce((sum, amount) => sum + amount, 0n)).toBe(BigInt(minor));
      }
    }
  });

  it('keeps exact totals and category sums for 15,000 expenses', () => {
    const ledger = {
      ...accounts(),
      movements: Array.from({ length: 15_000 }, (_, index) => ({
        ...expense(index, `2026-${String((index % 12) + 1).padStart(2, '0')}-15`, '9007199254740993'),
        category: index % 2 === 0 ? 'Food' : 'Books',
      })),
    };
    const series = personalSpending(ledger).get('MXN')!;

    expect(series.size).toBe(12);
    for (const { month, totals } of personalMonths(ledger)) {
      expect(series.get(month)?.total).toBe(1250n * 9007199254740993n);
      expect(series.get(month)?.total).toBe(BigInt(totals[0].minor));
      expect([...spendingGroups(series.get(month)).values()]).toEqual([BigInt(totals[0].minor)]);
    }
  });

  it('represents an empty ledger and an empty comparison', () => {
    expect(personalSpending(emptyLedger()).size).toBe(0);
    expect(compareSpending(new Map(), '2026-05', '2026-06-15')).toMatchObject({
      total: 0n,
      previousTotal: 0n,
      groups: [],
    });
  });

  it('preserves a signed amount in the chart data', () => {
    const series = spendingSeries([{ date: '2026-04-01', currency: 'MXN', groups: [['Food', -50n]] }]);

    expect(compareSpending(series.get('MXN')!, '2026-04', '2026-06-15')).toMatchObject({
      total: -50n,
      groups: [{ name: 'Food', amount: -50n, difference: -50n }],
    });
  });
});
