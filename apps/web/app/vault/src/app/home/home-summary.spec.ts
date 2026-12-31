import {
  addAccount,
  applyBootstrap,
  applyCarryover,
  bootstrapDigest,
  budgetPeriodContaining,
  budgetsForPeriod,
  type BootstrapPlan,
  emptyLedger,
  postMovement,
  proposeCarryovers,
  setBudget,
  voidMovement,
} from '@nive/finance';

import { personalSummary } from '../finance/personal/personal-summary';

import { homeBudget, recentExpenses } from './home-summary';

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

it('shows all current budgets written by nive_bootstrap without a signup receipt', async () => {
  const plan: BootstrapPlan = {
    accounts: [{ name: 'Synthetic checking', currency: 'MXN', openingMinor: '0' }],
    transactions: [
      {
        account: 'Synthetic checking',
        kind: 'expense',
        date: today,
        amountMinor: '2000',
        category: 'Transit',
        note: '',
      },
    ],
    budgets: [
      {
        account: 'Synthetic checking',
        category: 'Transit',
        periodKind: 'biweekly',
        periodStart: '2026-12-01',
        limitMinor: '120000',
        basisMonths: [],
      },
      { account: 'Synthetic checking', category: 'Food', month: '2026-12', limitMinor: '280000', basisMonths: [] },
    ],
  };
  const digest = await bootstrapDigest(plan);
  const ledger = await applyBootstrap(emptyLedger(), plan, digest, () => crypto.randomUUID());

  expect(homeBudget(ledger, today)).toMatchObject({
    kind: 'current',
    figures: [{ amountMinor: '398000', count: 2, days: null }],
  });
});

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

it.each([
  ['2026-12-09', { kind: 'current', figures: [{ amountMinor: '435000', days: 7, count: 1 }] }],
  ['2026-12-15', { kind: 'current', figures: [{ amountMinor: '435000', days: 1 }] }],
  ['2026-12-16', { kind: 'future', start: '2027-01-01', schedule: 'biweekly', figures: [{ amountMinor: '1200000' }] }],
  ['2026-12-31', { kind: 'future', start: '2027-01-01' }],
  ['2027-01-01', { kind: 'current', figures: [{ amountMinor: '1200000', days: 15 }] }],
  ['2027-01-16', { kind: 'ended', end: '2027-01-15' }],
] as const)('shows the appropriate budget state on %s', (date, expected) => {
  const ledger = setBudget(setup().main, {
    accountId: cash,
    category: defaults.category,
    periodKind: defaults.period,
    periodStart: '2027-01-01',
    basisMonths: [],
    limitMinor: '1200000',
  });

  expect(homeBudget(ledger, date)).toMatchObject(expected);
  expect(homeBudget(setup().ledger, date)).toBeNull();
});

it.each([
  [undefined, ['MXN', 'USD']],
  ['USD', ['USD', 'MXN']],
  ['EUR', ['MXN', 'USD']],
] as const)(
  'sums mixed periods and orders currencies independently with signup currency %s',
  (preferred, currencies) => {
    const ledger = addAccount(setup().main, dollars, { name: 'Dólares', currency: 'USD', openingMinor: '0' });
    const archived = crypto.randomUUID();
    const withArchive = addAccount(ledger, archived, { name: 'Archived', currency: 'MXN', openingMinor: '0' });
    const budgets = [
      { accountId: dollars, category: 'Viaje', periodKind: 'biweekly', periodStart: '2026-12-01' },
      { accountId: cash, category: 'Despensa', periodKind: 'monthly', periodStart: '2026-12-01' },
      { accountId: archived, category: 'Archived', periodKind: 'weekly', periodStart: '2026-12-07' },
      { accountId: cash, category: 'Transporte', periodKind: 'biweekly', periodStart: '2026-11-16' },
    ] as const;
    const withBudgets = budgets.reduce(
      (value, budget) => setBudget(value, { ...budget, basisMonths: [], limitMinor: '58000' }),
      withArchive,
    );
    const summary = homeBudget(
      {
        ...withBudgets,
        accounts: withBudgets.accounts.map((account) =>
          account.id === archived ? { ...account, archived: true } : account,
        ),
      },
      today,
      preferred,
    );

    expect(summary?.kind).toBe('current');
    expect(summary?.kind === 'current' && summary.figures.map(({ currency }) => currency)).toEqual(currencies);
    expect(summary).toMatchObject({
      figures: expect.arrayContaining([
        { currency: 'MXN', amountMinor: '493000', overspent: false, days: null, count: 2 },
        { currency: 'USD', amountMinor: '58000', overspent: false, days: 7, count: 1 },
      ]),
    });
  },
);

it('breaks a tie between currencies consistently, regardless of ledger order', () => {
  const ledger = addAccount(setup().main, dollars, { name: 'Dólares', currency: 'USD', openingMinor: '0' });
  const mixed = setBudget(ledger, {
    accountId: dollars,
    category: 'Viaje',
    month: '2026-12',
    limitMinor: '1200',
    basisMonths: [],
  });

  expect(homeBudget({ ...mixed, budgets: [...mixed.budgets].reverse() }, today)).toMatchObject({
    figures: [{ currency: 'MXN' }, { currency: 'USD' }],
  });
});

it('uses another category after the signup budget ends', () => {
  const ledger = setBudget(setup().main, {
    accountId: cash,
    category: 'Transporte',
    periodKind: 'biweekly',
    periodStart: '2026-12-16',
    basisMonths: [],
    limitMinor: '25000',
  });

  expect(homeBudget(ledger, '2026-12-16')).toMatchObject({ kind: 'current', figures: [{ amountMinor: '25000' }] });
});

it('matches Personal and Budget with approved carryover, overspending, and a voided expense', async () => {
  const day = '2026-12-16';
  const current = budgetPeriodContaining('biweekly', day);
  const { main } = setup();
  const plan = setBudget(main, {
    accountId: cash,
    category: defaults.category,
    periodKind: 'biweekly',
    periodStart: day,
    basisMonths: [],
    limitMinor: '10000',
  });
  const [carryover] = await proposeCarryovers(plan, day);
  const carried = await applyCarryover(plan, carryover, day);

  let ledger = postMovement(
    carried,
    crypto.randomUUID(),
    { kind: 'expense', date: day, accountId: cash, amountMinor: '450000', note: '' },
    defaults.category,
  );
  const cancelled = crypto.randomUUID();

  ledger = postMovement(
    ledger,
    cancelled,
    { kind: 'expense', date: day, accountId: cash, amountMinor: '3000', note: '' },
    defaults.category,
  );

  ledger = voidMovement(ledger, cancelled);

  expect(homeBudget(ledger, day)).toMatchObject({ figures: [{ amountMinor: '5000', overspent: true }] });
  expect(personalSummary(ledger, day).budgets).toEqual([{ currency: 'MXN', minor: '-5000' }]);
  expect(budgetsForPeriod(ledger, current, day)).toMatchObject([{ availableMinor: '-5000', carryoverMinor: '435000' }]);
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

  expect(homeBudget(ledger, today)).toMatchObject({ figures: [{ amountMinor: '426500' }] });
  expect(homeBudget(linked, today)).toMatchObject({ figures: [{ amountMinor: '435000' }] });
  expect(recentExpenses(linked, today)).toEqual([]);
});
