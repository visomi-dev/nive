import { emptyLedger, postMovement, type Ledger } from '@nive/finance';
import { createHouseholdLedger, type HouseholdLedger } from '@nive/household';

import { upcomingExpenses } from './upcoming-expenses';

const cash = { id: crypto.randomUUID(), name: 'Checking', openingMinor: '200000', currency: 'MXN' } as const;
const card = {
  id: crypto.randomUUID(),
  name: 'Blue card',
  openingMinor: '-50000',
  currency: 'MXN',
  profile: {
    kind: 'debt',
    subtype: 'credit_card',
    paymentDay: 31,
    statementCutDay: 20,
    minimumPaymentMinor: '1000',
    annualRateBps: 0,
  },
} as const;
const loan = {
  ...card,
  id: crypto.randomUUID(),
  name: 'Loan',
  profile: { kind: 'debt', subtype: 'fixed_loan', paymentDay: 10, fixedPaymentMinor: '2000', annualRateBps: 0 },
} as const;
const owner = { id: crypto.randomUUID(), name: 'Ana' };
const household = createHouseholdLedger('USD', owner);
const recurring = {
  id: crypto.randomUUID(),
  payerId: owner.id,
  description: 'Internet',
  amountMinor: '73900',
  dayOfMonth: 2,
  active: true,
};
const posted = {
  id: crypto.randomUUID(),
  recurringId: recurring.id,
  payerId: owner.id,
  description: 'Internet',
  amountMinor: '73900',
  date: '2027-01-02',
};
const plan = {
  id: crypto.randomUUID(),
  name: 'Groceries',
  date: '2027-01-03',
  items: [],
  archived: false,
};
const base: Ledger = { ...emptyLedger(), accounts: [cash] };
const withCard = { ...base, accounts: [cash, card] };
const expense = (date: string, note: string) => ({
  kind: 'expense' as const,
  accountId: cash.id,
  date,
  note,
  amountMinor: '14500',
});
const payment = (date: string, amountMinor: string) => ({
  kind: 'transfer' as const,
  accountId: cash.id,
  destinationId: card.id,
  note: '',
  date,
  amountMinor,
});

type Case = {
  title: string;
  today: string;
  personal?: Ledger;
  shared?: HouseholdLedger;
  expected: unknown[][];
};

const cases: Case[] = [
  {
    title: 'returns nothing when only past movements exist',
    today: '2026-12-30',
    personal: postMovement(base, crypto.randomUUID(), expense('2026-12-29', 'Coffee')),
    expected: [],
  },
  {
    title: 'sorts both spaces, includes day 30, and stops at five',
    today: '2026-12-30',
    personal: ['2027-01-29', '2027-01-30', '2027-01-04', '2027-01-05', '2027-01-06'].reduce(
      (ledger, date) => postMovement(ledger, crypto.randomUUID(), expense(date, 'Saved expense')),
      base,
    ),
    shared: { ...household, recurring: [recurring], plannedPurchases: [plan] },
    expected: [
      ['2027-01-02', 'household', 'recurring', 'Internet', '73900', 'USD'],
      ['2027-01-03', 'household', 'purchase', 'Groceries', undefined, 'USD'],
      ['2027-01-04', 'personal', 'saved', 'Saved expense', '14500', 'MXN'],
      ['2027-01-05', 'personal', 'saved', 'Saved expense', '14500', 'MXN'],
      ['2027-01-06', 'personal', 'saved', 'Saved expense', '14500', 'MXN'],
    ],
  },
  {
    title: 'includes today for plans, includes day 30 and excludes day 31 for saved expenses',
    today: '2026-12-30',
    personal: ['2026-12-30', '2027-01-29', '2027-01-30'].reduce(
      (ledger, date) => postMovement(ledger, crypto.randomUUID(), expense(date, 'Saved expense')),
      base,
    ),
    shared: {
      ...household,
      plannedPurchases: [{ ...plan, date: '2026-12-30', manualEstimateMinor: '240000' }],
    },
    expected: [
      ['2026-12-30', 'household', 'purchase', 'Groceries', '240000', 'USD'],
      ['2027-01-29', 'personal', 'saved', 'Saved expense', '14500', 'MXN'],
    ],
  },
  {
    title: 'skips posted recurring and recorded or archived purchases',
    today: '2026-12-30',
    shared: {
      ...household,
      expenses: [posted],
      recurring: [recurring, { ...recurring, id: crypto.randomUUID(), active: false }],
      plannedPurchases: [
        { ...plan, expenseId: posted.id },
        { ...plan, id: crypto.randomUUID(), archived: true },
      ],
    },
    expected: [['2027-01-02', 'household', 'saved', 'Internet', '73900', 'USD']],
  },
  {
    title: 'shows a recurrence again after voiding and uses the priced purchase lines',
    today: '2027-01-01',
    shared: {
      ...household,
      expenses: [{ ...posted, voided: true }],
      recurring: [recurring],
      plannedPurchases: [
        {
          ...plan,
          manualEstimateMinor: '9',
          items: [{ id: crypto.randomUUID(), name: 'Rice', quantity: '1.5', unitPriceMinor: '120', done: false }],
        },
      ],
    },
    expected: [
      ['2027-01-02', 'household', 'recurring', 'Internet', '73900', 'USD'],
      ['2027-01-03', 'household', 'purchase', 'Groceries', '180', 'USD'],
    ],
  },
  {
    title: 'clamps days in short months and includes a partial balance due',
    today: '2027-02-01',
    personal: postMovement(
      { ...base, accounts: [cash, card, loan, { ...card, id: crypto.randomUUID(), archived: true }] },
      crypto.randomUUID(),
      payment('2027-02-01', '300'),
    ),
    shared: { ...household, recurring: [{ ...recurring, dayOfMonth: 31 }] },
    expected: [
      ['2027-02-10', 'personal', 'payment', 'Loan', '2000', 'MXN'],
      ['2027-02-28', 'personal', 'minimum', 'Blue card', '700', 'MXN'],
      ['2027-02-28', 'household', 'recurring', 'Internet', '73900', 'USD'],
    ],
  },
  {
    title: 'omits fully paid minimums',
    today: '2027-02-01',
    personal: postMovement(withCard, crypto.randomUUID(), payment('2027-02-01', '1000')),
    expected: [],
  },
  {
    title: 'uses the approved payment and subtracts transfers through today',
    today: '2027-02-01',
    personal: {
      ...postMovement(withCard, crypto.randomUUID(), payment('2027-02-01', '1000')),
      debtPlans: [
        {
          startMonth: '2027-02',
          currency: 'MXN',
          monthlyCapMinor: '5000',
          strategy: 'avalanche',
          debts: [{ accountId: card.id, accountName: card.name, profile: card.profile, owedMinor: '50000' }],
        },
      ],
    },
    expected: [['2027-02-28', 'personal', 'plan', 'Blue card', '4000', 'MXN']],
  },
  {
    title: 'does not count a voided Personal expense',
    today: '2027-01-01',
    personal: {
      ...base,
      movements: postMovement(base, crypto.randomUUID(), expense('2027-01-06', 'Voided')).movements.map((entry) => ({
        ...entry,
        voided: true,
      })),
    },
    expected: [],
  },
];

it.each(cases)('$title', ({ today, personal = base, shared = null, expected }) => {
  const expenses = upcomingExpenses(personal, shared, today);

  expect(
    expenses.map(({ date, source, kind, name, amountMinor, currency }) => [
      date,
      source,
      kind,
      name,
      amountMinor,
      currency,
    ]),
  ).toEqual(expected);
});
