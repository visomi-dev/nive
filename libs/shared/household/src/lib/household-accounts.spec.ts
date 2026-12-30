import { expect, it } from 'vitest';

import { householdAccountBalances, maxHouseholdAccounts } from './household-accounts';
import { householdBlockEntryLimit, householdCapacity, householdEntryLimit } from './household-capacity';
import {
  householdIndexText,
  joinHouseholdLedger,
  readHouseholdLedger,
  splitHouseholdLedger,
} from './household-ledger-codec';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  dueRecurring,
  parseHouseholdLedger,
  planHouseholdLedger,
  type HouseholdLedger,
} from './household-ledger';
import { householdMonth, householdMonths, householdSpending } from './household-months';
import { householdPurchasePlan } from './household-purchases';

const id = () => crypto.randomUUID();
const owner = { id: id(), name: 'Synthetic owner' };
const first = { id: id(), name: 'Everyday', openingMinor: '9007199254740995', openingDate: '2026-05-03' };
const second = { id: id(), name: 'Savings', openingMinor: '-500', openingDate: '2026-05-05' };
const date = '2026-05-06';
const expense = {
  id: id(),
  payerId: owner.id,
  description: 'Synthetic purchase',
  date,
  amountMinor: '9007199254740996',
  accountId: first.id,
};
const contribution = { id: id(), memberId: owner.id, accountId: first.id, date, amountMinor: '50' };
const transfer = { id: id(), fromAccountId: first.id, toAccountId: second.id, date, amountMinor: '725' };
const balance = (ledger: HouseholdLedger) => householdAccountBalances(ledger).map(({ balanceMinor }) => balanceMinor);

function opened(version: HouseholdLedger['version'] = 2) {
  return planHouseholdLedger({ ...createHouseholdLedger('MXN', owner), version }, false, (apply) => {
    apply({ kind: 'add-account', value: first });
    apply({ kind: 'add-account', value: second });
  });
}

it('charges one balance and groups spending under the account instead of the payer', () => {
  const starting = opened();
  const funded = changeHouseholdLedger(starting, { kind: 'add-contribution', value: contribution });
  const paid = changeHouseholdLedger(funded, { kind: 'add-expense', value: expense });

  expect(balance(paid)).toEqual(['49', '-500']);
  expect(householdMonth(paid, '2026-05')).toMatchObject({
    spentMinor: expense.amountMinor,
    contributedMinor: '50',
    accounts: [
      { id: first.id, paidMinor: expense.amountMinor },
      { id: second.id, paidMinor: '0' },
    ],
    members: [{ id: owner.id, paidMinor: '0', contributedMinor: '50' }],
  });

  const edited = changeHouseholdLedger(paid, {
    kind: 'edit-expense',
    value: { ...expense, amountMinor: '700', date: '2026-06-01', accountId: second.id },
  });
  const moved = changeHouseholdLedger(edited, {
    kind: 'edit-contribution',
    value: { ...contribution, amountMinor: '200', date: '2026-06-02', accountId: second.id },
  });

  expect(balance(edited)).toEqual(['9007199254741045', '-1200']);
  expect(balance(moved)).toEqual(['9007199254740995', '-1000']);
  expect(householdMonth(moved, '2026-05')).toMatchObject({ spentMinor: '0', contributedMinor: '0' });
  expect(householdMonth(moved, '2026-06')).toMatchObject({ spentMinor: '700', contributedMinor: '200' });

  const voided = planHouseholdLedger(moved, false, (apply) => {
    apply({ kind: 'void-expense', id: expense.id });
    apply({ kind: 'void-contribution', id: contribution.id });
  });

  expect(balance(voided)).toEqual(balance(starting));
  expect(voided.expenses[0]).toMatchObject({ id: expense.id, accountId: second.id, voided: true });
  expect(voided.contributions[0]).toMatchObject({ id: contribution.id, accountId: second.id, voided: true });
  expect(() => changeHouseholdLedger(paid, { kind: 'add-expense', value: expense })).toThrow();
});

it('keeps transfers neutral across dates and keeps voided transfers in history', () => {
  const ledger = changeHouseholdLedger(opened(), { kind: 'add-expense', value: expense });
  const moved = changeHouseholdLedger(ledger, { kind: 'add-transfer', value: transfer });

  expect(balance(moved)).toEqual(['-726', '225']);
  expect(
    balance(moved)
      .map(BigInt)
      .reduce((a, b) => a + b),
  ).toBe(-501n);
  expect(householdMonth(moved, '2026-05')).toEqual(householdMonth(ledger, '2026-05'));
  expect(householdSpending(moved)).toEqual(householdSpending(ledger));
  expect(householdPurchasePlan(moved, date)).toEqual(householdPurchasePlan(ledger, date));

  const value = {
    ...transfer,
    fromAccountId: second.id,
    toAccountId: first.id,
    amountMinor: '250',
    date: '2026-06-01',
    note: 'Reserve',
  };
  const edited = changeHouseholdLedger(moved, { kind: 'edit-transfer', value });

  expect(balance(edited)).toEqual(['249', '-750']);
  expect(householdMonths(edited)).toEqual(householdMonths(ledger));
  expect(() => changeHouseholdLedger(moved, { kind: 'add-transfer', value: transfer })).toThrow(
    'household_entry_conflict',
  );

  const voided = changeHouseholdLedger(edited, { kind: 'void-transfer', id: transfer.id });

  expect(balance(voided)).toEqual(balance(ledger));
  expect(voided.transfers).toEqual([{ ...value, voided: true }]);
  expect(() => changeHouseholdLedger(voided, { kind: 'edit-transfer', value })).toThrow('household_entry_unavailable');
});

it('requires existing distinct accounts and dates at or after both opening dates', () => {
  const ledger = opened();

  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-transfer', value: { ...transfer, toAccountId: first.id } }),
  ).toThrow('household_transfer_same_account');
  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-transfer', value: { ...transfer, toAccountId: id() } }),
  ).toThrow('household_account_unavailable');
  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-transfer', value: { ...transfer, date: first.openingDate } }),
  ).toThrow('household_account_before_opening');
  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-expense', value: { ...expense, date: '2026-05-02' } }),
  ).toThrow('household_account_before_opening');
  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-contribution', value: { ...contribution, date: '2026-05-02' } }),
  ).toThrow('household_account_before_opening');
  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-expense', value: { ...expense, account: first.name } }),
  ).toThrow();

  const linked = changeHouseholdLedger(ledger, { kind: 'add-transfer', value: transfer });
  const voided = changeHouseholdLedger(linked, { kind: 'void-transfer', id: transfer.id });

  expect(() =>
    changeHouseholdLedger(voided, { kind: 'edit-account', value: { ...second, openingDate: '2026-05-07' } }),
  ).toThrow('household_account_before_opening');

  const legacy = changeHouseholdLedger(ledger, {
    kind: 'add-expense',
    value: { ...expense, accountId: undefined, account: first.name },
  });

  expect(balance(legacy)).toEqual(balance(ledger));
  expect(householdMonth(legacy, '2026-05').members[0].paidMinor).toBe(expense.amountMinor);
});

it.each([2, 3] as const)(
  'records purchases and recurring expenses once and preserves archived history in v%i',
  (version) => {
    const scheduled = planHouseholdLedger(opened(version), false, (apply) => {
      apply({ kind: 'create-purchase', value: { id: transfer.id, name: 'Market', date, items: [] } });
      apply({
        kind: 'add-recurring',
        value: {
          id: contribution.id,
          description: 'Rent',
          payerId: owner.id,
          dayOfMonth: 4,
          amountMinor: '100',
          accountId: second.id,
        },
      });
    });
    const record = {
      kind: 'record-purchase',
      id: transfer.id,
      expenseId: expense.id,
      amountMinor: '70',
      payerId: owner.id,
      date,
      accountId: second.id,
    } as const;
    const paid = changeHouseholdLedger(scheduled, record);
    const post = { kind: 'post-recurring', recurringId: contribution.id, expenseId: id(), month: '2026-06' } as const;

    expect(dueRecurring(paid, '2026-05')).toEqual([]);
    expect(() => changeHouseholdLedger(paid, { ...post, month: '2026-05' })).toThrow(
      'household_account_before_opening',
    );
    expect(() => changeHouseholdLedger(paid, record)).toThrow('household_purchase_unavailable');

    const posted = changeHouseholdLedger(paid, post);

    expect(posted.expenses[1]).toMatchObject({ accountId: second.id, recurringId: contribution.id });
    expect(balance(posted)[1]).toBe('-670');
    expect(() => changeHouseholdLedger(posted, { ...post, expenseId: id() })).toThrow('household_recurring_posted');
    expect(() => changeHouseholdLedger(posted, { kind: 'archive-account', id: second.id })).toThrow(
      'household_account_recurring',
    );

    const archived = planHouseholdLedger(posted, false, (apply) => {
      apply({ kind: 'pause-recurring', id: contribution.id });
      apply({ kind: 'archive-account', id: second.id });
    });
    const { accountId: _accountId, ...withoutAccount } = expense;
    const edited = changeHouseholdLedger(archived, {
      kind: 'edit-expense',
      value: { ...withoutAccount, amountMinor: '90' },
    });

    expect(edited.expenses[0].accountId).toBe(second.id);
    expect(balance(edited)[1]).toBe('-690');
    expect(() => changeHouseholdLedger(archived, { kind: 'resume-recurring', id: contribution.id })).toThrow(
      'household_account_recurring',
    );
    expect(() => changeHouseholdLedger(archived, { kind: 'add-transfer', value: transfer })).toThrow(
      'household_account_unavailable',
    );

    const reopened = changeHouseholdLedger(edited, { kind: 'void-expense', id: expense.id });

    expect(reopened.plannedPurchases?.[0].expenseId).toBeUndefined();
    expect(balance(reopened)[1]).toBe('-600');
  },
);

it('bounds accounts and counts transfers with contributions in v2 and all entries in v3', () => {
  const ledger = opened();

  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-account', value: { ...first, id: id(), name: ' EVERYDAY ' } }),
  ).toThrow('household_account_duplicate');

  const full = {
    ...ledger,
    accounts: Array.from({ length: maxHouseholdAccounts }, (_, index) => ({ ...first, id: id(), archived: index > 0 })),
  };

  expect(() => parseHouseholdLedger(full)).not.toThrow();
  expect(() => changeHouseholdLedger(full, { kind: 'add-account', value: second })).toThrow('household_account_limit');

  const transfers = Array.from({ length: householdEntryLimit - 1 }, () => ({ ...transfer, id: id(), voided: true }));
  const legacy = { ...ledger, transfers, contributions: [contribution] };

  expect(householdCapacity(legacy)[1]?.remaining).toBe(0);
  expect(() => changeHouseholdLedger(legacy, { kind: 'add-transfer', value: transfer })).toThrow(
    'household_capacity_full',
  );

  const blocks = {
    ...ledger,
    version: 3 as const,
    transfers: Array.from({ length: householdBlockEntryLimit - 1 }, () => ({ ...transfer, id: id() })),
    expenses: [expense],
  };

  expect(householdCapacity(blocks)[0].remaining).toBe(0);
  expect(() => changeHouseholdLedger(blocks, { kind: 'add-transfer', value: transfer })).toThrow(
    'household_capacity_full',
  );
});

it('round trips version 2 and block writes with transfer dates, history and balances', async () => {
  const ledger = planHouseholdLedger(opened(), false, (apply) => {
    apply({ kind: 'add-transfer', value: transfer });
    apply({ kind: 'void-transfer', id: transfer.id });
    apply({ kind: 'add-transfer', value: { ...transfer, id: id(), date: '2026-06-01' } });
    apply({ kind: 'add-expense', value: expense });
    apply({ kind: 'add-contribution', value: contribution });
  });

  const text = JSON.stringify(ledger);
  const v2 = await readHouseholdLedger(text, async () => undefined);

  expect(JSON.stringify(v2)).toBe(text);

  const layout = splitHouseholdLedger(ledger, id);
  const v3 = joinHouseholdLedger(layout.index, [...layout.units].reverse());

  expect(householdIndexText(layout.index)).not.toContain('"transfers"');
  expect(layout.index.accounts).toEqual(ledger.accounts);
  expect(layout.index.blocks.map(({ month, count }) => [month, count])).toEqual([
    ['2026-05', 3],
    ['2026-06', 1],
  ]);
  expect(v3).toEqual({ ...ledger, version: 3 });
  expect(balance(v3)).toEqual(balance(v2));

  const { voided: _voided, ...value } = ledger.transfers![1];
  const edited = changeHouseholdLedger(v3, { kind: 'edit-transfer', value: { ...value, date: '2026-07-01' } });
  const update = splitHouseholdLedger(edited, id, layout);

  expect(update.index.blocks.map(({ month }) => month)).toEqual(['2026-05', '2026-07']);
  expect(joinHouseholdLedger(update.index, update.units)).toEqual(edited);
});
