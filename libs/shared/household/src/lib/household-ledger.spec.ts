import { describe, expect, it } from 'vitest';

import { householdBlockEntryLimit, householdCapacity } from './household-capacity';
import { changeHouseholdLedger, createHouseholdLedger, dueRecurring, householdLedgerSchema } from './household-ledger';
import { householdEntriesForMonth, householdMonth } from './household-months';

const owner = { id: '07f80f3c-c471-4600-98c5-6b025af337b1', name: 'Sample owner' };
const other = { id: '07f80f3c-c471-4600-98c5-6b025af337b2', name: 'Sample member' };
const expense = {
  id: 'eb8d62ba-6115-4a5e-9824-862c7c804d9c',
  date: '2026-06-04',
  payerId: owner.id,
  description: 'Sample utilities',
  amountMinor: '9007199254740993',
};
const contribution = {
  id: '78b303d6-3938-46b1-a56b-e9b89c12c46c',
  date: '2026-06-11',
  memberId: other.id,
  amountMinor: '1800',
};
const recurring = {
  id: '249cd12f-2bce-4ef9-8836-0731cb56c28d',
  description: ' Sample utilities ',
  payerId: owner.id,
  amountMinor: '1850',
  dayOfMonth: 4,
};
const postRecurring = {
  kind: 'post-recurring',
  recurringId: recurring.id,
  expenseId: expense.id,
  month: '2026-02',
} as const;

describe('household ledger', () => {
  it('preserves an optional Household name independently of the owner name', () => {
    const ledger = createHouseholdLedger('MXN', owner, ' Sample home ');
    const renamed = changeHouseholdLedger(ledger, { kind: 'rename-member', id: owner.id, name: 'New display name' });

    expect(householdLedgerSchema.parse(renamed)).toMatchObject({
      name: 'Sample home',
      members: [{ id: owner.id, name: 'New display name' }],
    });
    expect(createHouseholdLedger('MXN', owner)).not.toHaveProperty('name');
  });

  it('tracks monthly spending and contributions by member with exact minor-unit totals', () => {
    const created = createHouseholdLedger('MXN', owner);
    const ledger = householdLedgerSchema.parse({ ...created, members: [owner, other] });
    const withExpense = changeHouseholdLedger(ledger, { kind: 'add-expense', value: expense });
    const withBoth = changeHouseholdLedger(withExpense, { kind: 'add-contribution', value: contribution });

    expect(householdMonth(withBoth, '2026-06')).toEqual({
      spentMinor: expense.amountMinor,
      contributedMinor: '1800',
      members: [
        { ...owner, paidMinor: expense.amountMinor, contributedMinor: '0' },
        { ...other, paidMinor: '0', contributedMinor: '1800' },
      ],
    });
    expect(householdMonth(withBoth, '2026-07')).toMatchObject({ spentMinor: '0', contributedMinor: '0' });
    expect(ledger.expenses).toEqual([]);
  });

  it('edits, renames and voids entries without dropping their records', () => {
    const ledger = householdLedgerSchema.parse({
      ...createHouseholdLedger('USD', owner),
      expenses: [expense],
      contributions: [{ ...contribution, memberId: owner.id }],
    });
    const renamed = changeHouseholdLedger(ledger, { kind: 'rename-member', id: owner.id, name: ' Sample label ' });
    const editedExpense = changeHouseholdLedger(renamed, {
      kind: 'edit-expense',
      value: { ...expense, amountMinor: '421' },
    });
    const edited = changeHouseholdLedger(editedExpense, {
      kind: 'edit-contribution',
      value: { ...contribution, memberId: owner.id, note: 'Sample note', amountMinor: '500' },
    });

    expect(householdMonth(edited, '2026-06')).toMatchObject({
      spentMinor: '421',
      contributedMinor: '500',
      members: [{ name: 'Sample label' }],
    });

    const voidedExpense = changeHouseholdLedger(edited, { kind: 'void-expense', id: expense.id });
    const voided = changeHouseholdLedger(voidedExpense, { kind: 'void-contribution', id: contribution.id });

    expect(voided.expenses[0]).toMatchObject({ voided: true, amountMinor: '421' });
    expect(voided.contributions[0]).toMatchObject({ voided: true, note: 'Sample note' });
    expect(householdMonth(voided, '2026-06')).toMatchObject({ spentMinor: '0', contributedMinor: '0' });
    expect(() => changeHouseholdLedger(voided, { kind: 'edit-expense', value: expense })).toThrow();
    expect(() => changeHouseholdLedger(voided, { kind: 'rename-member', id: other.id, name: 'Sample' })).toThrow();
  });

  it('reconciles monthly rows and totals when a leap-day expense moves to March', () => {
    const leapDay = { ...expense, date: '2024-02-29' };
    const march = { ...expense, id: recurring.id, date: '2024-03-01', amountMinor: '1', payerId: other.id };
    const deposit = { ...contribution, date: '2024-02-29' };
    const ledger = householdLedgerSchema.parse({
      ...createHouseholdLedger('KWD', owner),
      members: [owner, other],
      expenses: [leapDay, march],
      contributions: [deposit],
    });
    const edited = changeHouseholdLedger(ledger, { kind: 'edit-expense', value: { ...leapDay, date: march.date } });
    const voided = changeHouseholdLedger(edited, { kind: 'void-expense', id: march.id });

    expect(householdEntriesForMonth(ledger, '2024-02')).toEqual({ expenses: [leapDay], contributions: [deposit] });
    expect(householdMonth(ledger, '2024-02')).toMatchObject({
      spentMinor: leapDay.amountMinor,
      contributedMinor: '1800',
    });
    expect(householdMonth(edited, '2024-02')).toMatchObject({ spentMinor: '0', contributedMinor: '1800' });
    expect(householdMonth(edited, '2024-03')).toMatchObject({ spentMinor: '9007199254740994', contributedMinor: '0' });
    expect(householdMonth(voided, '2024-03')).toMatchObject({ spentMinor: leapDay.amountMinor, contributedMinor: '0' });
    expect(householdEntriesForMonth(voided, '2024-03').expenses[1]).toEqual({ ...march, voided: true });
  });

  it('enforces membership references, bounded collections and private domain fields', () => {
    const ledger = createHouseholdLedger('JPY', owner);

    for (const invalid of [
      { ...ledger, accounts: [] },
      { ...ledger, members: [{ ...owner, accountId: other.id }] },
      { ...ledger, members: [owner, owner] },
      { ...ledger, expenses: [{ ...expense, date: '2026-02-30' }] },
      { ...ledger, expenses: [{ ...expense, amountMinor: '0' }] },
      { ...ledger, expenses: [expense, expense] },
      { ...ledger, expenses: Array.from({ length: 401 }, () => ({ ...expense, id: crypto.randomUUID() })) },
      { ...ledger, contributions: [contribution] },
    ]) {
      expect(householdLedgerSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('accepts version 1 ledgers without recurrence and validates templates and references', () => {
    const ledger = createHouseholdLedger('MXN', owner);
    const valid = { ...recurring, active: true };

    expect(householdLedgerSchema.parse(ledger).recurring).toBeUndefined();
    expect(dueRecurring(ledger, '2026-02')).toEqual([]);

    for (const invalid of [
      { ...ledger, recurring: [{ ...valid, payerId: other.id }] },
      { ...ledger, recurring: [{ ...valid, description: '   ' }] },
      { ...ledger, recurring: [{ ...valid, description: 'x'.repeat(141) }] },
      { ...ledger, recurring: [{ ...valid, amountMinor: '0' }] },
      { ...ledger, recurring: [{ ...valid, dayOfMonth: 0 }] },
      { ...ledger, recurring: [{ ...valid, dayOfMonth: 29 }] },
      { ...ledger, recurring: [{ ...valid, dayOfMonth: 1.5 }] },
      { ...ledger, recurring: [valid, valid] },
      { ...ledger, recurring: Array.from({ length: 51 }, () => ({ ...valid, id: crypto.randomUUID() })) },
      { ...ledger, expenses: [{ ...expense, recurringId: recurring.id }] },
      { ...ledger, recurring: [valid], expenses: [{ ...expense, recurringId: 'unknown' }] },
    ]) {
      expect(householdLedgerSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('records an active template once per month and makes it due again after a void', () => {
    const ledger = createHouseholdLedger('MXN', owner);
    const added = changeHouseholdLedger(ledger, { kind: 'add-recurring', value: recurring });

    expect(dueRecurring(added, '2026-02')).toMatchObject([
      { ...recurring, description: 'Sample utilities', active: true },
    ]);
    expect(added.expenses).toEqual([]);
    expect(() => changeHouseholdLedger(ledger, postRecurring)).toThrow('household_entry_unavailable');
    expect(() => changeHouseholdLedger(added, { ...postRecurring, month: '2026-13' })).toThrow();

    const posted = changeHouseholdLedger(added, postRecurring);

    expect(posted.expenses).toEqual([
      { ...expense, recurringId: recurring.id, date: '2026-02-04', amountMinor: '1850' },
    ]);
    expect(householdMonth(posted, '2026-02').spentMinor).toBe('1850');
    expect(dueRecurring(posted, '2026-02')).toEqual([]);
    expect(dueRecurring(posted, '2026-03')).toEqual(added.recurring);
    expect(() => changeHouseholdLedger(posted, postRecurring)).toThrow('household_recurring_posted');
    expect(() =>
      changeHouseholdLedger(posted, { kind: 'edit-expense', value: { ...expense, date: '2026-03-04' } }),
    ).toThrow('household_recurring_month');
    expect(() =>
      changeHouseholdLedger(posted, { kind: 'edit-expense', value: { ...expense, date: '2027-02-04' } }),
    ).toThrow('household_recurring_month');

    const edited = changeHouseholdLedger(posted, {
      kind: 'edit-expense',
      value: { ...expense, date: '2026-02-28', amountMinor: '1900' },
    });

    expect(edited.expenses[0]).toMatchObject({ recurringId: recurring.id, date: '2026-02-28' });
    expect(dueRecurring(edited, '2026-02')).toEqual([]);

    const voided = changeHouseholdLedger(edited, { kind: 'void-expense', id: expense.id });
    const reposted = changeHouseholdLedger(voided, { ...postRecurring, expenseId: crypto.randomUUID() });

    expect(dueRecurring(voided, '2026-02')).toEqual(added.recurring);
    expect(reposted.expenses).toHaveLength(2);
    expect(dueRecurring(reposted, '2026-02')).toEqual([]);
  });

  it('preserves previously recorded expenses when editing, pausing and resuming a template', () => {
    const ledger = createHouseholdLedger('MXN', owner);
    const added = changeHouseholdLedger(ledger, { kind: 'add-recurring', value: recurring });
    const posted = changeHouseholdLedger(added, postRecurring);
    const paused = changeHouseholdLedger(posted, { kind: 'pause-recurring', id: recurring.id });
    const march = { ...postRecurring, month: '2026-03', expenseId: crypto.randomUUID() };

    expect(dueRecurring(paused, march.month)).toEqual([]);
    expect(() => changeHouseholdLedger(paused, march)).toThrow('household_entry_unavailable');

    const edited = changeHouseholdLedger(paused, {
      kind: 'edit-recurring',
      value: { ...recurring, amountMinor: '2000', dayOfMonth: 28 },
    });

    expect(dueRecurring(edited, march.month)).toEqual([]);

    const resumed = changeHouseholdLedger(edited, { kind: 'resume-recurring', id: recurring.id });
    const next = changeHouseholdLedger(resumed, march);

    expect(next.expenses[0]).toEqual(posted.expenses[0]);
    expect(next.expenses[1]).toMatchObject({ date: '2026-03-28', amountMinor: '2000', recurringId: recurring.id });
  });
});

it('retains separate 400-entry storage limits and counts voided rows', () => {
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    expenses: Array.from({ length: 400 }, () => ({ ...expense, id: crypto.randomUUID(), voided: true })),
    contributions: Array.from({ length: 400 }, () => ({
      ...contribution,
      id: crypto.randomUUID(),
      memberId: owner.id,
      voided: true,
    })),
  };

  expect(householdLedgerSchema.safeParse(ledger).success).toBe(true);
  expect(householdCapacity(ledger)).toEqual([
    { kind: 'expense', used: 400, limit: 400, remaining: 0 },
    { kind: 'contribution', used: 400, limit: 400, remaining: 0 },
  ]);
  expect(householdLedgerSchema.safeParse({ ...ledger, expenses: [...ledger.expenses, expense] }).success).toBe(false);
  expect(
    householdLedgerSchema.safeParse({
      ...ledger,
      contributions: [...ledger.contributions, { ...contribution, memberId: owner.id }],
    }).success,
  ).toBe(false);
});

it('counts voided entries against the combined cap while allowing edits and voids', () => {
  const ledger = {
    ...createHouseholdLedger('MXN', owner),
    version: 3 as const,
    expenses: [
      expense,
      ...Array.from({ length: householdBlockEntryLimit - 2501 }, () => ({
        ...expense,
        id: crypto.randomUUID(),
        voided: true,
      })),
    ],
    contributions: Array.from({ length: 2500 }, () => ({
      ...contribution,
      id: crypto.randomUUID(),
      memberId: owner.id,
      voided: true,
    })),
  };

  expect(householdCapacity(ledger)).toEqual([
    { kind: 'combined', used: householdBlockEntryLimit, limit: householdBlockEntryLimit, remaining: 0 },
  ]);
  expect(() =>
    changeHouseholdLedger(ledger, { kind: 'add-expense', value: { ...expense, id: crypto.randomUUID() } }),
  ).toThrow('household_capacity_full');

  const edited = changeHouseholdLedger(ledger, { kind: 'edit-expense', value: { ...expense, amountMinor: '10' } });
  const voided = changeHouseholdLedger(edited, { kind: 'void-expense', id: expense.id });

  expect(voided.expenses[0]).toMatchObject({ amountMinor: '10', voided: true });
  expect(householdCapacity(voided)).toEqual(householdCapacity(ledger));
});
