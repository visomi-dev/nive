import { addAccount, archiveAccount, editMovement, emptyLedger, postMovement, voidMovement } from '@nive/finance';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  mergeHouseholdParticipants,
  type HouseholdLedger,
} from '@nive/household';
import { describe, expect, it } from 'vitest';

import { reviewKeptLedger } from './kept-ledger-changes';

const id = () => crypto.randomUUID();
const date = '2026-11-15';
const accountId = id();
const entryId = id();
const otherId = id();
const payerId = id();

const personal = addAccount(emptyLedger(), accountId, { name: 'Cash', currency: 'MXN', openingMinor: '0' });
const expenses = { kind: 'expense' as const, date, accountId, amountMinor: '25000', note: 'Demo Pharmacy' };
const post = (entry = entryId) => postMovement(personal, entry, expenses);
const household = createHouseholdLedger('MXN', { id: payerId, name: 'Demo owner' }, 'Demo Household');
const members = [payerId];
const expense = (entry = entryId) => ({ id: entry, date, payerId, amountMinor: '25000', description: 'Demo Pharmacy' });
const add = (ledger: HouseholdLedger, entry = entryId) =>
  changeHouseholdLedger(ledger, {
    kind: 'add-expense',
    value: expense(entry),
  });

describe('Personal review', () => {
  it('retains other entries and adds only the missing transaction with its original ID', () => {
    const latest = post(otherId);
    const result = reviewKeptLedger({ base: personal, proposal: post() }, latest);

    expect(result.rows).toMatchObject([{ kind: 'add', proposed: { label: 'Demo Pharmacy', amount: '25000' } }]);
    expect(result.next).toMatchObject({ movements: [{ id: otherId }, { id: entryId }] });
  });

  it('reviews an edit and void together', () => {
    const base = postMovement(post(), otherId, expenses);
    const edited = editMovement(base, entryId, { amountMinor: '29000' });
    const proposal = voidMovement(edited, otherId);
    const result = reviewKeptLedger({ base, proposal }, base);

    expect(result.rows).toMatchObject([{ kind: 'edit', proposed: { amount: '29000' } }, { kind: 'remove' }]);
    expect(result.next).toEqual(proposal);
  });

  it('blocks an edit to an entry changed elsewhere or voided there', () => {
    const base = post();
    const proposal = editMovement(base, entryId, { amountMinor: '29000' });
    const latest = editMovement(base, entryId, { amountMinor: '23000' });
    const result = reviewKeptLedger({ base, proposal }, latest);

    expect(result.rows).toMatchObject([
      { issue: 'changed', current: { amount: '23000' }, proposed: { amount: '29000' } },
    ]);

    expect(result.next).toBeUndefined();
    expect(reviewKeptLedger({ base, proposal }, voidMovement(base, entryId)).next).toBeUndefined();
  });

  it('skips an existing identical transaction and blocks posting to an archived account', () => {
    const proposal = post();
    const already = reviewKeptLedger({ base: personal, proposal }, proposal);
    const archived = reviewKeptLedger({ base: personal, proposal }, archiveAccount(personal, accountId));

    expect(already.rows).toMatchObject([{ issue: 'present' }]);
    expect(already.next).toBe(proposal);
    expect(archived.rows).toMatchObject([{ issue: 'unavailable' }]);
    expect(archived.next).toBeUndefined();
  });
});

describe('Household review', () => {
  it('retains other expenses and adds only the missing expense with its original ID', () => {
    const latest = add(household, otherId);
    const result = reviewKeptLedger({ base: household, proposal: add(household) }, latest, members);

    expect(result.rows).toMatchObject([{ kind: 'add', proposed: { label: 'Demo Pharmacy', amount: '25000' } }]);
    expect(result.next).toMatchObject({ expenses: [{ id: otherId }, { id: entryId }] });
  });

  it('reviews an edit and void together', () => {
    const base = add(add(household), otherId);
    const edited = changeHouseholdLedger(base, { kind: 'edit-expense', value: { ...expense(), amountMinor: '29000' } });
    const proposal = changeHouseholdLedger(edited, { kind: 'void-expense', id: otherId });
    const result = reviewKeptLedger({ base, proposal }, base, members);

    expect(result.rows).toMatchObject([{ kind: 'edit', proposed: { amount: '29000' } }, { kind: 'remove' }]);
    expect(result.next).toEqual(proposal);
  });

  it('blocks an expense changed elsewhere or voided there', () => {
    const base = add(household);
    const proposal = changeHouseholdLedger(base, {
      kind: 'edit-expense',
      value: { ...expense(), amountMinor: '29000' },
    });
    const latest = changeHouseholdLedger(base, { kind: 'edit-expense', value: { ...expense(), amountMinor: '23000' } });
    const result = reviewKeptLedger({ base, proposal }, latest, members);
    const voided = changeHouseholdLedger(base, { kind: 'void-expense', id: entryId });

    expect(result.rows).toMatchObject([
      { issue: 'changed', current: { amount: '23000' }, proposed: { amount: '29000' } },
    ]);

    expect(result.next).toBeUndefined();
    expect(reviewKeptLedger({ base, proposal }, voided, members).next).toBeUndefined();
  });

  it('skips an identical expense and blocks a missing participant', () => {
    const proposal = add(household);
    const already = reviewKeptLedger({ base: household, proposal }, proposal, members);
    const removed = reviewKeptLedger({ base: household, proposal }, household, []);

    expect(already.rows).toMatchObject([{ issue: 'present' }]);
    expect(already.next).toBe(proposal);
    expect(removed.rows).toMatchObject([{ issue: 'unavailable' }]);
    expect(removed.next).toBeUndefined();
  });

  it('keeps the copy if the Household account has since been archived', () => {
    const base = changeHouseholdLedger(household, {
      kind: 'add-account',
      value: { id: accountId, name: 'Demo Household cash', openingMinor: '0', openingDate: date },
    });
    const proposal = changeHouseholdLedger(base, { kind: 'add-expense', value: { ...expense(), accountId } });
    const latest = changeHouseholdLedger(base, { kind: 'archive-account', id: accountId });
    const result = reviewKeptLedger({ base, proposal }, latest, members);

    expect(result.rows).toMatchObject([{ issue: 'unavailable', proposed: { account: 'Demo Household cash' } }]);
    expect(result.next).toBeUndefined();
  });

  it('replays a transfer between active Household accounts', () => {
    const cash = { id: accountId, name: 'Demo cash', openingMinor: '50000', openingDate: date };
    const savings = { id: otherId, name: 'Demo savings', openingMinor: '0', openingDate: date };
    const base = [cash, savings].reduce(
      (ledger, value) => changeHouseholdLedger(ledger, { kind: 'add-account', value }),
      household,
    );
    const value = { id: entryId, date, fromAccountId: accountId, toAccountId: otherId, amountMinor: '25000' };
    const proposal = changeHouseholdLedger(base, { kind: 'add-transfer', value });
    const result = reviewKeptLedger({ base, proposal }, base, members);

    expect(result.rows).toMatchObject([{ kind: 'add', proposed: { account: cash.name, destination: savings.name } }]);
    expect(result.next).toEqual(proposal);
  });

  it('recognizes the editor resolving an invite label without applying participant changes', () => {
    const memberId = id();
    const base = { ...household, inviteLabels: { [id()]: { memberId, name: 'Demo resident' } } };
    const proposal = add(mergeHouseholdParticipants(base, [{ id: memberId }]));
    const latest = add(base, otherId);
    const result = reviewKeptLedger({ base, proposal }, latest, [...members, memberId]);

    expect(result.next).toMatchObject({ members: latest.members, expenses: [expense(otherId), expense()] });
  });
});
