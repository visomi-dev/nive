import { addAccount, emptyLedger, postMovement, setBudget, voidMovement } from '@nive/finance';

import { homeBalance, recentExpenses } from './home-summary';

const cash = 'a408d5e8-4265-4ce9-9bda-47058a186d2b';
const dollars = 'cedd04de-81c6-452b-8e53-619115177ff4';
const today = '2026-12-09';
const defaults = {
  accountId: cash,
  accountName: 'Efectivo',
  category: 'Mis gastos',
  currency: 'MXN',
  period: 'biweekly',
} as const;

function setup() {
  const ledger = addAccount(emptyLedger(), cash, { name: 'Efectivo', currency: 'MXN', openingMinor: '0' });
  const main = setBudget(ledger, {
    accountId: cash,
    category: defaults.category,
    periodKind: defaults.period,
    periodStart: '2026-12-01',
    basisMonths: [],
    limitMinor: '435000',
  });

  return { ledger, main };
}

it('shows one budget with seven days left, including today', () => {
  expect(homeBalance(setup().main, defaults, today)).toEqual({
    amountMinor: '435000',
    overspent: false,
    currency: 'MXN',
    count: 1,
    days: 7,
  });
});

it('sums minor units from budgets with the same currency and exact period', () => {
  const { main } = setup();
  const ledger = setBudget(main, {
    accountId: cash,
    category: 'Transporte',
    periodKind: 'biweekly',
    periodStart: '2026-12-01',
    basisMonths: [],
    limitMinor: '25050',
  });

  expect(homeBalance(ledger, defaults, today)).toMatchObject({ amountMinor: '460050', count: 2 });
});

it('ignores different currencies, periods with the same start, and earlier periods', () => {
  const { main } = setup();
  const ledger = addAccount(main, dollars, { name: 'Dólares', currency: 'USD', openingMinor: '0' });
  const otherBudgets = [
    { accountId: dollars, category: 'Viaje', periodKind: 'biweekly', periodStart: '2026-12-01' },
    { accountId: cash, category: 'Despensa', periodKind: 'monthly', periodStart: '2026-12-01' },
    { accountId: cash, category: 'Transporte', periodKind: 'biweekly', periodStart: '2026-11-16' },
  ] as const;
  const withOtherBudgets = otherBudgets.reduce(
    (value, budget) => setBudget(value, { ...budget, basisMonths: [], limitMinor: '58000' }),
    ledger,
  );

  expect(homeBalance(withOtherBudgets, defaults, today)).toMatchObject({ amountMinor: '435000', count: 1 });
});

it('reports the overspent amount and includes the last day', () => {
  const { main } = setup();
  const ledger = postMovement(
    main,
    crypto.randomUUID(),
    { kind: 'expense', accountId: cash, amountMinor: '467000', date: '2026-12-15', note: 'Despensa' },
    defaults.category,
  );

  expect(homeBalance(ledger, defaults, '2026-12-15')).toMatchObject({
    amountMinor: '32000',
    days: 1,
    overspent: true,
  });
});

it('shows no plan when the main budget has no line in the current period', () => {
  const ledger = setBudget(setup().main, {
    accountId: cash,
    category: 'Transporte',
    periodKind: 'biweekly',
    periodStart: '2026-12-16',
    basisMonths: [],
    limitMinor: '25000',
  });

  expect(homeBalance(ledger, defaults, '2026-12-16')).toBeNull();
});

it('shows at most three expenses ordered by date and then reverse entry order', () => {
  const entries = [
    { date: '2026-12-08', note: 'Súper' },
    { date: today, note: 'Recarga del Metro' },
    { date: today, note: 'Tacos de canasta' },
    { date: '2026-12-01', note: 'Pan dulce' },
    { date: today, note: 'Pedido cancelado' },
  ];
  const ledger = entries.reduce(
    (value, entry) =>
      postMovement(value, crypto.randomUUID(), { ...entry, kind: 'expense', accountId: cash, amountMinor: '8500' }),
    setup().ledger,
  );
  const withIncome = postMovement(ledger, crypto.randomUUID(), {
    kind: 'income',
    date: today,
    note: 'Pago',
    accountId: cash,
    amountMinor: '100000',
  });
  const withVoid = voidMovement(withIncome, ledger.movements.at(-1)!.id);

  expect(recentExpenses(withVoid, today).map(({ movement }) => movement.note)).toEqual([
    'Tacos de canasta',
    'Recarga del Metro',
    'Súper',
  ]);
});

it('shows budget availability and recent expenses without purchases shared to the Household', () => {
  const ledger = postMovement(
    setup().main,
    crypto.randomUUID(),
    { kind: 'expense', date: today, accountId: cash, amountMinor: '8500', note: 'Synthetic shared purchase' },
    defaults.category,
  );
  const linked = {
    ...ledger,
    movements: [
      {
        ...ledger.movements[0],
        householdLink: {
          kind: 'expense' as const,
          tenantId: crypto.randomUUID(),
          scopeId: crypto.randomUUID(),
          entryId: crypto.randomUUID(),
        },
      },
    ],
  };

  expect(homeBalance(ledger, defaults, today)?.amountMinor).toBe('426500');
  expect(homeBalance(linked, defaults, today)?.amountMinor).toBe('435000');
  expect(recentExpenses(linked, today)).toEqual([]);
});
