import { expect, it } from 'vitest';

import { budgetPeriodContaining } from './budget-period';
import { applyCarryover, proposeCarryovers } from './budgets';
import { dailySummary, dailySummarySchema } from './daily-summary';
import { addAccount, archiveAccount, emptyLedger, postMovement, setBudget, voidMovement } from './ledger';

const today = '2026-02-12';
const id = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const cash = id(1);
const savings = id(2);
const dollars = id(3);
const archived = id(4);

it('groups balances and current mixed-period budgets by currency, including approved carryover and overspending', async () => {
  let ledger = addAccount(emptyLedger(), cash, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '10000' });

  ledger = addAccount(ledger, savings, { name: 'Synthetic savings', currency: 'MXN', openingMinor: '5000' });
  ledger = addAccount(ledger, dollars, { name: 'Synthetic dollars', currency: 'USD', openingMinor: '5000' });
  ledger = addAccount(ledger, archived, { name: 'Synthetic euros', currency: 'EUR', openingMinor: '4500' });
  ledger = archiveAccount(ledger, archived);

  for (const [accountId, category, amountMinor] of [
    [cash, 'Books', '1000'],
    [cash, 'Food', '2000'],
    [dollars, 'Transit', '4500'],
  ] as const) {
    ledger = postMovement(
      ledger,
      id(ledger.movements.length + 5),
      { kind: 'expense', accountId, amountMinor, date: today, note: 'Synthetic expense' },
      category,
    );
  }

  for (const [accountId, category, periodKind, periodStart, limitMinor] of [
    [cash, 'Books', 'weekly', '2026-02-02', '2000'],
    [cash, 'Books', 'weekly', '2026-02-09', '2500'],
    [cash, 'Food', 'monthly', '2026-02-01', '5000'],
    [dollars, 'Transit', 'monthly', '2026-01-01', '4000'],
    [dollars, 'Transit', 'monthly', '2026-02-01', '4000'],
  ] as const) {
    ledger = setBudget(ledger, { accountId, category, periodKind, periodStart, limitMinor, basisMonths: [] });
  }

  const proposals = await proposeCarryovers(ledger, today);

  expect(proposals).toHaveLength(2);

  const approved = await applyCarryover(
    ledger,
    proposals.find(({ category }) => category === 'Books')!,
    today,
  );

  const summary = await dailySummary(approved, today);
  const result = dailySummarySchema.parse(summary);

  expect(result.balances).toEqual([
    { currency: 'MXN', balanceMinor: '12000' },
    { currency: 'USD', balanceMinor: '500' },
  ]);
  expect(result.available).toEqual([
    {
      currency: 'MXN',
      periods: [budgetPeriodContaining('weekly', today), budgetPeriodContaining('monthly', today)],
      plannedMinor: '7500',
      carryoverMinor: '2000',
      spentMinor: '3000',
      availableMinor: '6500',
      overspentMinor: '0',
    },
    {
      currency: 'USD',
      periods: [budgetPeriodContaining('monthly', today)],
      plannedMinor: '4000',
      carryoverMinor: '0',
      spentMinor: '4500',
      availableMinor: '0',
      overspentMinor: '500',
    },
  ]);
  expect(result.pending).toBe(1);
  expect(result.recent[0]).toEqual({
    id: id(7),
    date: today,
    kind: 'expense',
    note: 'Synthetic expense',
    amountMinor: '4500',
    currency: 'USD',
    accountName: 'Synthetic dollars',
    category: 'Transit',
  });
});

it('returns the five latest non-void movements by date and then insertion order', async () => {
  let ledger = addAccount(emptyLedger(), cash, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });
  const days = [12, 9, 11, 10, 12, 12, 10];

  for (const [index, day] of days.entries()) {
    ledger = postMovement(ledger, id(index + 5), {
      kind: 'income',
      accountId: cash,
      amountMinor: '100',
      date: `2026-02-${String(day).padStart(2, '0')}`,
      note: '',
    });
  }

  ledger = voidMovement(ledger, id(10));

  const { recent, balances } = await dailySummary(ledger, today);

  expect(recent.map((movement) => movement.id)).toEqual([9, 5, 7, 11, 8].map(id));
  expect(balances).toEqual([{ currency: 'MXN', balanceMinor: '600' }]);
  expect(ledger.movements.map((movement) => movement.id)).toEqual(days.map((_, index) => id(index + 5)));
});

it('returns an empty summary for an empty ledger', async () => {
  await expect(dailySummary(emptyLedger(), today)).resolves.toEqual({
    balances: [],
    available: [],
    forHousehold: { totals: [], accounts: [] },
    pending: 0,
    recent: [],
  });
});

it('uses today for balances and recent movements and retains archived budgets in period history', async () => {
  let ledger = addAccount(emptyLedger(), cash, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '20' });

  ledger = addAccount(ledger, archived, { name: 'Synthetic archive', currency: 'MXN', openingMinor: '30' });
  ledger = setBudget(ledger, {
    accountId: archived,
    category: 'Books',
    month: '2026-02',
    limitMinor: '30',
    basisMonths: [],
  });
  ledger = archiveAccount(ledger, archived);
  ledger = postMovement(ledger, id(5), { accountId: cash, kind: 'expense', amountMinor: '5', date: today, note: '' });
  ledger = postMovement(ledger, id(6), {
    accountId: cash,
    kind: 'income',
    amountMinor: '50',
    date: '2026-02-13',
    note: '',
  });

  await expect(dailySummary(ledger, today)).resolves.toMatchObject({
    balances: [{ currency: 'MXN', balanceMinor: '15' }],
    available: [],
    recent: [{ id: id(5) }],
  });
});
