import { expect, it, vi } from 'vitest';

import { budgetPeriodContaining, localCalendarDate } from './budget-period';
import { budgetsForPeriod } from './budgets';
import { classifyFinanceChange } from './change-plan';
import {
  addAccount,
  editMovement,
  emptyLedger,
  formatMoney,
  parseMoney,
  postMovement,
  setBudget,
  voidMovement,
  type Currency,
  type Ledger,
} from './ledger';
import {
  accountBalances,
  categorySpending,
  closingBalances,
  movementBalances,
  personalMonths,
  summarize,
} from './ledger-queries';

const id = (n: number) => `f1000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const currencies = ['MXN', 'MXN', 'USD', 'EUR', 'JPY', 'KWD'] as const;
const dates = ['2024-01-31', '2024-02-01', '2024-02-15', '2024-02-16', '2024-02-29', '2024-03-01'];
const categories = ['Books', 'Food'];
const months = ['2024-01', '2024-02', '2024-03'];

function generatedLedger(seed: number): Ledger {
  let state = seed;
  const pick = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;

    return (state >>> 16) % limit;
  };

  let ledger = emptyLedger();

  for (const [index, currency] of currencies.entries()) {
    const accountId = id(index + 1);

    ledger = addAccount(ledger, accountId, {
      name: `Synthetic account ${index}`,
      currency,
      openingMinor: (9007199254740993n * BigInt(index - 2)).toString(),
    });

    for (const month of months) {
      for (const category of categories) {
        ledger = setBudget(ledger, { accountId, month, category, limitMinor: '9007199254740993', basisMonths: [] });
      }
    }
  }

  for (let row = 0; row < 60; row++) {
    ledger = postMovement(
      ledger,
      id(100 + row),
      {
        accountId: id(pick(currencies.length) + 1),
        amountMinor: (9007199254740993n + BigInt(pick(30000))).toString(),
        date: dates[pick(dates.length)],
        kind: pick(3) === 0 ? 'income' : 'expense',
        note: '',
      },
      categories[pick(categories.length)],
    );

    if (row % 7 === 0) {
      ledger = voidMovement(ledger, id(100 + row));
    }
  }

  return ledger;
}

function reconcile(ledger: Ledger, month: string, start: string, end: string): void {
  const active = ledger.movements.filter(({ voided }) => !voided);
  const inMonth = active.filter(({ movement }) => movement.date >= start && movement.date <= end);
  const beforeMonth = active.filter(({ movement }) => movement.date < start);
  const { accounts, totals } = summarize(ledger, month);
  const budget = budgetsForPeriod(ledger, budgetPeriodContaining('monthly', start), end);
  const movementTotals = movementBalances(ledger, { month });

  expect(accounts).toEqual(accountBalances(ledger, end));
  expect(accounts).toEqual(closingBalances(ledger, month));

  for (const [index, account] of ledger.accounts.entries()) {
    const delta = ({ movement }: (typeof active)[number]) => {
      const amount = BigInt(movement.amountMinor);

      if (movement.kind === 'transfer' && movement.destinationId === account.id) {
        return amount;
      }

      if (movement.accountId !== account.id) {
        return 0n;
      }

      return movement.kind === 'income' ? amount : -amount;
    };
    const opening = beforeMonth.reduce((balance, entry) => balance + delta(entry), BigInt(account.openingMinor));
    const change = inMonth.reduce((balance, entry) => balance + delta(entry), 0n);

    expect(movementTotals[index].opening).toBe(opening.toString());
    expect(movementTotals[index].change).toBe(change.toString());
    expect(accounts[index].balanceMinor).toBe((opening + change).toString());
  }

  for (const { currency, incomeMinor, expenseMinor } of totals) {
    const ids = new Set(
      ledger.accounts.filter((account) => account.currency === currency).map((account) => account.id),
    );
    const sum = (kind: 'income' | 'expense') =>
      inMonth
        .filter(({ movement }) => movement.kind === kind && ids.has(movement.accountId))
        .reduce((amount, { movement }) => amount + BigInt(movement.amountMinor), 0n);

    expect(incomeMinor).toBe(sum('income').toString());
    expect(expenseMinor).toBe(sum('expense').toString());
    expect(
      budget
        .filter((line) => line.currency === currency)
        .reduce((amount, line) => amount + BigInt(line.spentMinor), 0n),
    ).toBe(sum('expense'));
  }

  for (const line of budget) {
    expect(line.spentMinor).toBe(categorySpending(ledger, line.accountId, line.category, [month]));
    expect(BigInt(line.availableMinor)).toBe(
      BigInt(line.plannedMinor) + BigInt(line.carryoverMinor) - BigInt(line.spentMinor),
    );
  }
}

function worthByCurrency(ledger: Ledger, currency: Currency): bigint {
  return accountBalances(ledger)
    .filter((balance) => balance.currency === currency)
    .reduce((sum, balance) => sum + BigInt(balance.balanceMinor), 0n);
}

it.each([1, 106, 1729, 20240229])('reconciles generated ledgers across periods and currencies (seed %i)', (seed) => {
  const ledger = generatedLedger(seed);
  const transfer = {
    accountId: id(1),
    destinationId: id(2),
    amountMinor: '9007199254740993',
    date: '2024-02-29',
    kind: 'transfer',
    note: '',
  } as const;
  const moved = postMovement(ledger, id(200), transfer, 'Books');

  for (const currency of currencies) {
    expect(worthByCurrency(moved, currency)).toBe(worthByCurrency(ledger, currency));
    expect(parseMoney(formatMoney(transfer.amountMinor, currency), currency)).toBe(transfer.amountMinor);
  }

  expect(summarize(moved, '2024-02').totals).toEqual(summarize(ledger, '2024-02').totals);
  expect(movementBalances(moved, { month: '2024-02', kind: 'transfer', accountId: id(2) })[0].matched).toBe(
    transfer.amountMinor,
  );
  expect(() => postMovement(ledger, id(200), { ...transfer, destinationId: id(3) })).toThrow('transfer_invalid');

  reconcile(moved, '2024-01', '2024-01-01', '2024-01-31');
  reconcile(moved, '2024-02', '2024-02-01', '2024-02-29');
  reconcile(moved, '2024-03', '2024-03-01', '2024-03-31');
});

it('edits and voids only one movement and its dependent balances and budgets', () => {
  const movementId = id(200);
  const base = generatedLedger(106);
  const before = postMovement(
    base,
    movementId,
    {
      accountId: id(1),
      kind: 'expense',
      date: '2024-02-29',
      amountMinor: '25',
      note: '',
    },
    'Books',
  );
  const changes = { accountId: id(2), date: '2024-03-01', amountMinor: '29', category: 'Food' };
  const edited = editMovement(before, movementId, changes);
  const voided = voidMovement(edited, movementId);

  expect(edited.movements.slice(0, -1)).toEqual(base.movements);
  expect(voided.movements.slice(0, -1)).toEqual(base.movements);
  expect(voided.movements.at(-1)).toMatchObject({ id: movementId, voided: true, revision: 2 });
  expect(edited.budgets).toBe(before.budgets);
  expect(() => editMovement(before, movementId, { accountId: id(3) })).toThrow('account_currency_mismatch');

  for (const [month, end] of [
    ['2024-01', '2024-01-31'],
    ['2024-02', '2024-02-29'],
    ['2024-03', '2024-03-31'],
  ]) {
    reconcile(edited, month, `${month}-01`, end);
    expect(summarize(voided, month)).toEqual(summarize(base, month));
    expect(budgetsForPeriod(voided, budgetPeriodContaining('monthly', end), end)).toEqual(
      budgetsForPeriod(base, budgetPeriodContaining('monthly', end), end),
    );
  }

  expect(
    BigInt(categorySpending(edited, id(1), 'Books', ['2024-02'])) -
      BigInt(categorySpending(before, id(1), 'Books', ['2024-02'])),
  ).toBe(-25n);
  expect(
    BigInt(categorySpending(edited, id(2), 'Food', ['2024-03'])) -
      BigInt(categorySpending(before, id(2), 'Food', ['2024-03'])),
  ).toBe(29n);
});

it.each([
  ['UTC', '2024-03-01', 'sensitive'],
  ['America/Mexico_City', '2024-02-29', 'daily'],
] as const)('uses the local date in %s and keeps stored period dates unchanged', (zone, expected, sensitivity) => {
  vi.stubEnv('TZ', zone);

  try {
    const today = localCalendarDate(new Date('2024-03-01T00:30:00Z'));
    const movementId = id(200);
    const ledger = postMovement(
      generatedLedger(106),
      movementId,
      {
        accountId: id(1),
        kind: 'expense',
        date: '2024-01-31',
        amountMinor: '25',
        note: '',
      },
      'Books',
    );

    expect(today).toBe(expected);
    expect(
      classifyFinanceChange(ledger, [{ kind: 'edit_transaction', movementId, changes: { amountMinor: '30' } }], today),
    ).toBe(sensitivity);
    expect(budgetPeriodContaining('biweekly', '2024-02-29')).toEqual({
      kind: 'biweekly',
      start: '2024-02-16',
      end: '2024-02-29',
    });
    reconcile(ledger, '2024-02', '2024-02-01', '2024-02-29');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('lists Personal months with the same per-currency spending as the monthly summary', () => {
  let ledger = addAccount(emptyLedger(), id(1), { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' });

  ledger = addAccount(ledger, id(2), { name: 'Synthetic dollars', currency: 'USD', openingMinor: '0' });
  ledger = addAccount(ledger, id(3), { name: 'Synthetic card', currency: 'MXN', openingMinor: '0' });
  const payment = { accountId: id(1), date: '2028-03-12', kind: 'expense', amountMinor: '4500', note: '' } as const;

  ledger = postMovement(ledger, id(10), payment);
  ledger = postMovement(ledger, id(11), { ...payment, accountId: id(2), amountMinor: '100' });
  ledger = postMovement(ledger, id(12), { ...payment, kind: 'income', amountMinor: '190', note: 'Synthetic refund' });
  ledger = postMovement(ledger, id(13), { ...payment, kind: 'transfer', destinationId: id(3) });
  ledger = postMovement(ledger, id(14), { ...payment, date: '2028-02-08' });
  ledger = voidMovement(ledger, id(14));
  ledger = postMovement(ledger, id(15), payment);
  ledger = {
    ...ledger,
    movements: ledger.movements.map((entry) =>
      entry.id === id(15)
        ? { ...entry, householdLink: { kind: 'contribution', tenantId: id(20), scopeId: id(21), entryId: id(22) } }
        : entry,
    ),
  };

  expect(personalMonths(ledger)).toEqual([
    {
      month: '2028-03',
      totals: [
        { currency: 'MXN', minor: '4500' },
        { currency: 'USD', minor: '100' },
      ],
    },
    { month: '2028-02', totals: [{ currency: 'MXN', minor: '0' }] },
  ]);
  for (const { month, totals } of personalMonths(ledger)) {
    expect(summarize(ledger, month).totals).toEqual(
      expect.arrayContaining(
        totals.map(({ currency, minor }) => expect.objectContaining({ currency, expenseMinor: minor })),
      ),
    );
  }
});
