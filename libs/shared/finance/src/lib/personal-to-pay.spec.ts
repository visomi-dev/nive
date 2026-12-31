import { expect, it } from 'vitest';

import { approvedDebtPayments } from './debt-plans';
import { emptyLedger, postMovement, type Ledger } from './ledger';
import { personalToPay } from './personal-to-pay';

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cash = { id: id(1), name: 'Synthetic cash', currency: 'MXN', openingMinor: '80000' } as const;
const card = {
  id: id(2),
  name: 'Synthetic card',
  currency: 'MXN',
  openingMinor: '-50000',
  profile: {
    kind: 'debt',
    subtype: 'credit_card',
    paymentDay: 31,
    statementCutDay: 25,
    minimumPaymentMinor: '1000',
    annualRateBps: 0,
  },
} as const;
const loan = {
  ...card,
  id: id(3),
  name: 'Synthetic loan',
  profile: { kind: 'debt', subtype: 'fixed_loan', paymentDay: 20, fixedPaymentMinor: '3500', annualRateBps: 0 },
} as const;
const base = emptyLedger();

it.each([
  ['2026-12-01', '2026-12-15', '2026-12-31'],
  ['2026-12-15', '2026-12-15', '2026-12-31'],
  ['2026-12-16', '2026-12-31', '2027-01-15'],
  ['2026-12-31', '2026-12-31', '2027-01-15'],
  ['2026-02-28', '2026-02-28', '2026-03-15'],
  ['2028-02-29', '2028-02-29', '2028-03-15'],
  ['2026-04-30', '2026-04-30', '2026-05-15'],
])('selects both half-months from %s', (date, current, next) => {
  const pending = personalToPay({ ...base, accounts: [card] }, date);
  const groups = [pending.current, pending.next];

  expect(groups.map(({ period }) => period.end)).toEqual([current, next]);
  expect(groups.flatMap(({ items }) => items.map((item) => item.date))).toEqual([
    [current, next].find((end) => !end.endsWith('-15')),
  ]);
});

it('keeps late balances, subtracts booked transfers and keeps currencies separate', () => {
  const january = { ...loan, id: id(4), profile: { ...loan.profile, paymentDay: 11 } };
  const dollar = { ...loan, currency: 'USD', id: id(5), profile: { ...loan.profile, paymentDay: 18 } } as const;
  const paid = { ...card, id: id(6), openingMinor: '-1000' };
  const ledger = [id(2), id(6), id(3)].reduce<Ledger>(
    (current, destinationId, index) =>
      postMovement(current, id(7 + index), {
        kind: 'transfer',
        accountId: cash.id,
        destinationId,
        date: index === 2 ? '2026-12-31' : '2026-12-28',
        amountMinor: ['200', '1000', '3500'][index],
        note: '',
      }),
    {
      ...base,
      accounts: [cash, card, loan, january, dollar, paid, { ...loan, id: id(10), archived: true }],
    } satisfies Ledger,
  );
  const pending = personalToPay(ledger, '2026-12-30');

  expect(pending.current.items).toMatchObject([
    { accountId: dollar.id, date: '2026-12-18', kind: 'payment', amountMinor: '3500' },
    { accountId: loan.id, date: '2026-12-20', kind: 'payment', amountMinor: '3500' },
    { accountId: card.id, date: '2026-12-31', kind: 'minimum', amountMinor: '800' },
  ]);
  expect(pending.current.totals).toEqual([
    { currency: 'MXN', totalMinor: '4300' },
    { currency: 'USD', totalMinor: '3500' },
  ]);
  expect(pending.next.items).toMatchObject([{ accountId: january.id, date: '2027-01-11' }]);
});

it('uses an approved amount and subtracts a transfer made in that month', () => {
  const plan = {
    startMonth: '2026-12',
    currency: 'MXN',
    monthlyCapMinor: '3000',
    strategy: 'avalanche',
    debts: [{ accountId: card.id, accountName: card.name, owedMinor: '50000', profile: card.profile }],
    balanceDate: '2026-11-30',
  } as const;
  const snapshot = { ...plan, debts: [...plan.debts] };
  const ledger = postMovement({ ...base, accounts: [cash, card], debtPlans: [snapshot] }, id(7), {
    kind: 'transfer',
    accountId: cash.id,
    destinationId: card.id,
    date: '2026-12-28',
    amountMinor: '200',
    note: '',
  });
  const approved = approvedDebtPayments(snapshot).get('2026-12')!.get(card.id)!;

  expect(approved).toBe(3000n);
  expect(personalToPay(ledger, '2026-12-30').current.items).toMatchObject([{ kind: 'plan', amountMinor: '2800' }]);
});

it('returns eligible shopping lists without dates and with a complete estimate only', () => {
  const expenseId = id(20);
  const item = { id: id(10), name: 'Synthetic rice', estimateMinor: '750' };
  const list = { id: id(11), name: 'Synthetic groceries', accountId: cash.id, category: 'Food', archived: false };
  const ledger = postMovement(
    {
      ...base,
      accounts: [cash, { ...cash, id: id(8), archived: true }],
      shoppingLists: [
        { ...list, items: [item, { ...item, id: id(15), purchaseMovementId: expenseId }] },
        { ...list, id: id(12), items: [item, { id: id(16), name: 'Synthetic beans' }] },
        { ...list, id: id(13), archived: true, items: [item] },
        { ...list, id: id(14), items: [] },
        { ...list, id: id(17), items: [{ ...item, purchaseMovementId: expenseId }] },
        { ...list, id: id(18), accountId: id(8), items: [item] },
      ],
    },
    expenseId,
    { kind: 'expense', date: '2026-12-29', accountId: cash.id, amountMinor: '750', note: '' },
  );
  const { current, next, shopping } = personalToPay(ledger, '2026-12-30');

  expect(current).toMatchObject({ totals: [], items: [], withoutAmount: 0 });
  expect(next).toMatchObject({ totals: [], items: [], withoutAmount: 0 });
  expect(shopping).toEqual([
    { id: id(11), name: list.name, kind: 'shopping', currency: 'MXN', amountMinor: '750' },
    { id: id(12), name: list.name, kind: 'shopping', currency: 'MXN', amountMinor: undefined },
  ]);
  expect(personalToPay(base, '2026-12-30').shopping).toEqual([]);
});
