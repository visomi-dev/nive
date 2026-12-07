import { describe, expect, it } from 'vitest';

import {
  changeHouseholdLedger,
  createHouseholdLedger,
  householdLedgerSchema,
  householdMonth,
} from './household-ledger';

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

describe('household ledger', () => {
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
});
