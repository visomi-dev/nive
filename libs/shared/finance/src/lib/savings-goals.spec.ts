import { describe, expect, it } from 'vitest';

import { setAccountProfile } from './account-profile';
import {
  addAccount,
  archiveAccount,
  editMovement,
  emptyLedger,
  parseLedger,
  postMovement,
  voidMovement,
  type Ledger,
} from './ledger';
import { summarize } from './ledger-queries';
import { accountSavings, addSavingsGoal, recordValuation } from './savings-goals';

const id = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const cashId = id(1);
const savingsId = id(2);
const investmentId = id(3);
const foreignId = id(4);
const first = '2026-10-01';
const middle = '2026-10-15';
const last = '2026-10-31';
const after = '2026-11-01';

function accounts() {
  const cash = addAccount(emptyLedger(), cashId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '50000' });
  const savings = addAccount(cash, savingsId, {
    name: 'Synthetic savings',
    currency: 'MXN',
    openingMinor: '5000',
    profile: { kind: 'savings' },
  });
  const investment = addAccount(savings, investmentId, {
    name: 'Synthetic investment',
    currency: 'MXN',
    openingMinor: '6000',
    profile: { kind: 'investment' },
  });

  return addAccount(investment, foreignId, { name: 'Synthetic USD', currency: 'USD', openingMinor: '0' });
}

const deposit = (date: string, amountMinor: string, goalId?: string) => ({
  kind: 'transfer' as const,
  accountId: cashId,
  destinationId: savingsId,
  date,
  amountMinor,
  note: '',
  ...(goalId && { goalId }),
});

const withdrawal = (date: string, amount: string, goalId?: string) => ({
  ...deposit(date, amount, goalId),
  accountId: savingsId,
  destinationId: cashId,
});

const value = (ledger: Ledger, date: string, valueMinor: string) =>
  recordValuation(ledger, { accountId: savingsId, date, valueMinor });

const goal = {
  name: 'Synthetic goal',
  currency: 'MXN' as const,
  accountId: savingsId,
  startDate: middle,
  targetDate: after,
  targetMinor: '5000',
};

describe('dated account values', () => {
  it('sets a baseline, replaces the value for a date and calculates the latest return in chronological order', () => {
    let ledger = value(accounts(), last, '6800');

    expect(accountSavings(ledger, savingsId, middle).valuations).toEqual([]);
    expect(accountSavings(ledger, savingsId).latestReturn).toBeNull();

    ledger = value(ledger, first, '5000');
    ledger = postMovement(ledger, id(5), deposit(first, '200'));
    ledger = postMovement(ledger, id(6), deposit(middle, '1000'));
    ledger = postMovement(ledger, id(7), withdrawal(last, '300'));
    ledger = postMovement(ledger, id(8), deposit(after, '100'));
    ledger = value(ledger, last, '6200');

    expect(accountSavings(ledger, savingsId).valuations.map(({ date, valueMinor }) => [date, valueMinor])).toEqual([
      [first, '5000'],
      [last, '6200'],
    ]);
    expect(accountSavings(ledger, savingsId).latestReturn).toEqual({
      fromDate: first,
      throughDate: last,
      netCashFlowMinor: '700',
      returnMinor: '500',
    });
    expect(accountSavings(ledger, savingsId, middle).latestReturn).toBeNull();

    ledger = value(ledger, middle, '6300');

    expect(accountSavings(ledger, savingsId, middle).latestReturn).toMatchObject({ returnMinor: '300' });
    expect(accountSavings(ledger, savingsId).latestReturn).toMatchObject({
      fromDate: middle,
      netCashFlowMinor: '-300',
      returnMinor: '200',
    });
    expect(summarize(ledger, '2026-10').totals).toContainEqual({
      currency: 'MXN',
      incomeMinor: '0',
      expenseMinor: '0',
    });
    expect(ledger.movements).toHaveLength(4);
  });

  it('uses live movement revisions and handles income and expenses as recorded cash flows', () => {
    let ledger = recordValuation(accounts(), { accountId: investmentId, date: first, valueMinor: '6000' });

    ledger = recordValuation(ledger, { accountId: investmentId, date: last, valueMinor: '5600' });
    const flow = { accountId: investmentId, date: middle, note: '', amountMinor: '100' };

    ledger = postMovement(ledger, id(5), { kind: 'income', ...flow });
    ledger = postMovement(ledger, id(6), { kind: 'expense', ...flow, amountMinor: '300' });

    expect(accountSavings(ledger, investmentId).latestReturn).toMatchObject({ returnMinor: '-200' });

    ledger = editMovement(ledger, id(5), { amountMinor: '200' });
    ledger = voidMovement(ledger, id(6));

    expect(accountSavings(ledger, investmentId).latestReturn).toMatchObject({ returnMinor: '-600' });
    expect(summarize(ledger, '2026-10').totals).toContainEqual({
      currency: 'MXN',
      incomeMinor: '200',
      expenseMinor: '0',
    });
  });
});

describe('attributed savings goal progress', () => {
  it('counts net tagged transfers per goal across the inclusive date window and reflects edits and voids', () => {
    const repairId = id(5);
    const tripId = id(6);
    let ledger = addSavingsGoal(accounts(), repairId, { ...goal, name: 'Synthetic repair' });

    ledger = addSavingsGoal(ledger, tripId, { ...goal, name: 'Synthetic trip' });
    ledger = postMovement(ledger, id(7), deposit(first, '200', repairId));
    ledger = postMovement(ledger, id(8), deposit(middle, '1200', repairId));
    ledger = postMovement(ledger, id(9), deposit(middle, '500', tripId));
    ledger = postMovement(ledger, id(10), withdrawal(last, '400', repairId));
    ledger = postMovement(ledger, id(11), deposit(last, '500'));
    ledger = postMovement(ledger, id(12), deposit(after, '100', tripId));
    ledger = value(value(ledger, first, '5000'), last, '9000');

    const progress = (date: string) =>
      accountSavings(ledger, savingsId, date).goals.map((entry) => entry.progressMinor);

    expect(progress(first)).toEqual(['0', '0']);
    expect(progress(middle)).toEqual(['1200', '500']);
    expect(progress(last)).toEqual(['800', '500']);
    expect(progress(after)).toEqual(['800', '600']);

    ledger = editMovement(ledger, id(8), { amountMinor: '1700', goalId: tripId });
    expect(progress(last)).toEqual(['-400', '2200']);

    ledger = editMovement(ledger, id(8), { goalId: null });
    ledger = voidMovement(ledger, id(10));
    expect(progress(last)).toEqual(['0', '500']);
    expect(parseLedger(JSON.parse(JSON.stringify(ledger)))).toEqual(ledger);
  });

  it('validates goal accounts, currencies, dates and transfer endpoints', () => {
    const ledger = addSavingsGoal(accounts(), id(5), goal);

    expect(() => addSavingsGoal(ledger, id(6), { ...goal, accountId: cashId })).toThrow('savings_account_required');
    expect(() => addSavingsGoal(ledger, id(6), { ...goal, currency: 'USD' })).toThrow('goal_currency_mismatch');
    expect(() => addSavingsGoal(ledger, id(6), { ...goal, targetDate: first })).toThrow('goal_date_invalid');
    expect(() => value(archiveAccount(ledger, savingsId), first, '0')).toThrow('account_archived');
    expect(() => setAccountProfile(ledger, savingsId, null)).toThrow('savings_profile_in_use');
    expect(() => postMovement(ledger, id(7), deposit(middle, '200', id(6)))).toThrow('goal_transfer_invalid');
    expect(() =>
      postMovement(ledger, id(7), { ...deposit(middle, '200', id(5)), destinationId: investmentId }),
    ).toThrow('goal_transfer_invalid');
    expect(() => postMovement(ledger, id(7), { ...deposit(middle, '200', id(5)), accountId: foreignId })).toThrow(
      'transfer_invalid',
    );

    const posted = postMovement(ledger, id(7), deposit(middle, '200', id(5)));

    expect(() => editMovement(posted, id(7), { destinationId: investmentId })).toThrow('goal_transfer_invalid');
    expect(() => editMovement(posted, id(7), { destinationId: investmentId, goalId: null })).not.toThrow();

    const legacy = { ...posted, version: 1, accounts: posted.accounts.map(({ profile: _profile, ...rest }) => rest) };

    expect(() => parseLedger(legacy)).toThrow();
  });
});
