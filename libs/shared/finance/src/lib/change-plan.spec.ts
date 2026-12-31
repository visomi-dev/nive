import { describe, expect, it } from 'vitest';

import {
  applyChangePlan,
  applyFinanceOperation,
  changePlanDigest,
  changePlanListing,
  changePlanSummary,
  classifyFinanceChange,
  type ChangePlan,
  type FinanceOperation,
} from './change-plan';
import {
  addAccount,
  archiveAccount,
  categorizeMovement,
  editMovement,
  emptyLedger,
  ledgerSchema,
  listMovements,
  postMovement,
  renameAccount,
  setBudget,
  voidMovement,
  type AccountProfile,
} from './ledger';
import { accountBalances, categorySpending, summarize } from './ledger-queries';

const accountId = '10000000-0000-4000-8000-000000000001';
const savingsId = '10000000-0000-4000-8000-000000000002';
const movementId = '10000000-0000-4000-8000-000000000003';
const requestId = '10000000-0000-4000-8000-000000000004';
const checking = { name: 'Synthetic checking', currency: 'MXN' as const, openingMinor: '10000' };
const expense = {
  kind: 'expense' as const,
  accountId,
  amountMinor: '1200',
  date: '2026-12-08',
  note: 'Synthetic note',
};

function accounts() {
  const ledger = addAccount(emptyLedger(), accountId, checking);

  return addAccount(ledger, savingsId, { ...checking, name: 'Synthetic savings', openingMinor: '2500' });
}

function posted(date = expense.date) {
  return postMovement(accounts(), movementId, { ...expense, date });
}

it('marks only active, unlinked income as a reviewed Household withdrawal', async () => {
  const before = postMovement(accounts(), movementId, { ...expense, kind: 'income' });
  const operation = { kind: 'mark_household_withdrawal', movementId } satisfies FinanceOperation;
  const plan = { requestId, operations: [operation] };
  const digest = await changePlanDigest(plan);
  const apply = (ledger: ReturnType<typeof accounts>) =>
    applyChangePlan(ledger, plan, digest, () => crypto.randomUUID());

  expect(classifyFinanceChange(before, [operation], expense.date)).toBe('sensitive');
  expect(changePlanListing(plan).join(' ')).toContain(movementId);
  const { ledger, results } = await apply(before);

  expect(results).toEqual([{ movementId }]);
  expect(ledger.movements[0]).toMatchObject({
    movement: before.movements[0].movement,
    householdLink: { kind: 'withdrawal' },
    revision: 1,
  });
  expect(accountBalances(ledger)).toEqual(accountBalances(before));
  expect(listMovements(ledger, { kind: 'transfer' })).toEqual(ledger.movements);

  await expect(apply(posted())).rejects.toThrow('household_withdrawal_invalid');

  await expect(apply(voidMovement(before, movementId))).rejects.toThrow('movement_voided');

  await expect(applyFinanceOperation(ledger, operation, () => crypto.randomUUID())).rejects.toThrow(
    'household_withdrawal_invalid',
  );
});

it('reviews debt registration and profile changes without posting movements or counting card installments twice', async () => {
  const card = {
    kind: 'debt',
    subtype: 'credit_card',
    annualRateBps: 4500,
    paymentDay: 8,
    statementCutDay: 29,
    minimumPaymentMinor: '1000',
    installments: [{ totalMinor: '6000', installmentMinor: '2000', months: 3, firstDueMonth: '2027-01' }],
  } satisfies AccountProfile;
  const withCard = { ...checking, name: 'Synthetic card', openingMinor: '-7000' };
  const before = addAccount(addAccount(emptyLedger(), accountId, checking), savingsId, withCard);
  const operation = { kind: 'set_account_profile', accountId: savingsId, profile: card } satisfies FinanceOperation;
  const add = { kind: 'add_account', account: { ...withCard, profile: card } } satisfies FinanceOperation;
  const remove = { ...operation, profile: null };
  const plan = { requestId, operations: [operation] };
  const digest = await changePlanDigest(plan);
  const today = expense.date;

  expect(classifyFinanceChange(before, [add], today)).toBe('sensitive');
  expect(classifyFinanceChange(before, [operation], today)).toBe('sensitive');
  expect(classifyFinanceChange(before, [remove], today)).toBe('sensitive');

  await expect(changePlanDigest({ ...plan, operations: [remove] })).resolves.not.toBe(digest);

  const { ledger, results } = await applyChangePlan(before, plan, digest, () => crypto.randomUUID());

  expect(results).toEqual([{ accountId: savingsId }]);
  expect(ledger.accounts[1]).toEqual({ ...withCard, id: savingsId, profile: card });
  expect(ledger.movements).toHaveLength(0);
  expect(accountBalances(ledger)[1].balanceMinor).toBe('-7000');

  const paid = postMovement(ledger, movementId, {
    ...expense,
    kind: 'transfer',
    destinationId: savingsId,
    amountMinor: '2000',
  });
  const summary = summarize(paid, '2026-12');

  expect(summary.accounts.map(({ balanceMinor }) => balanceMinor)).toEqual(['8000', '-5000']);
  expect(summary.totals).toEqual([{ currency: 'MXN', incomeMinor: '0', expenseMinor: '0' }]);

  const edited = await applyFinanceOperation(paid, { ...operation, profile: { ...card, installments: [] } }, () => '');

  expect(edited.ledger.accounts[1].profile).toEqual({ ...card, installments: [] });

  const unmarked = await applyFinanceOperation(edited.ledger, remove, () => '');

  expect(unmarked.ledger.accounts[1]).toEqual(before.accounts[1]);
  expect(unmarked.ledger.movements).toBe(paid.movements);

  await expect(applyFinanceOperation(archiveAccount(paid, savingsId), remove, () => '')).rejects.toThrow(
    'account_archived',
  );
});

describe('ledger corrections', () => {
  it('renames and archives an account while retaining its balance and historical entries', () => {
    const before = posted();
    const renamed = renameAccount(before, accountId, 'Renamed checking');
    const ledger = archiveAccount(renamed, accountId);

    expect(before.accounts[0].name).toBe(checking.name);
    expect(accountBalances(ledger)[0]).toMatchObject({
      archived: true,
      name: 'Renamed checking',
      balanceMinor: '8800',
    });
    expect(ledger.movements).toEqual(before.movements);
    expect(() => postMovement(ledger, crypto.randomUUID(), expense)).toThrow('account_archived');
    expect(() =>
      postMovement(ledger, crypto.randomUUID(), {
        ...expense,
        kind: 'transfer',
        accountId: savingsId,
        destinationId: accountId,
      }),
    ).toThrow('account_archived');
    expect(() => renameAccount(before, requestId, 'No account')).toThrow('account_missing');
    expect(postMovement(ledger, movementId, expense)).toBe(ledger);
    expect(editMovement(ledger, movementId, { note: 'Historical correction' }).movements[0].revision).toBe(1);
  });

  it('reconciles corrections by amount, date and account and increments the revision on one record', () => {
    const before = posted();
    const changed = editMovement(before, movementId, { accountId: savingsId, amountMinor: '500', date: '2027-01-02' });
    const ledger = editMovement(changed, movementId, { note: '' });

    expect(ledger.movements).toEqual([
      {
        id: movementId,
        revision: 2,
        revisions: [
          { revision: 0, movement: expense },
          { revision: 1, movement: changed.movements[0].movement },
        ],
        movement: {
          ...expense,
          accountId: savingsId,
          amountMinor: '500',
          date: '2027-01-02',
          note: '',
        },
      },
    ]);
    expect(accountBalances(ledger).map((account) => account.balanceMinor)).toEqual(['10000', '2000']);
    expect(accountBalances(ledger, '2027-01-01').map((account) => account.balanceMinor)).toEqual(['10000', '2500']);
    expect(accountBalances(ledger, '2027-01-02')[1].balanceMinor).toBe('2000');
    expect(accountBalances(before)[0].balanceMinor).toBe('8800');
    expect(() => editMovement(before, movementId, { destinationId: savingsId })).toThrow('transfer_invalid');
    expect(() => editMovement(before, movementId, { amountMinor: '1.2' })).toThrow();
    const dollars = addAccount(before, requestId, { ...checking, currency: 'USD' });

    expect(() => editMovement(dollars, movementId, { accountId: requestId })).toThrow('account_currency_mismatch');
  });

  it('preserves the last known values when editing a legacy revision and changing its category', () => {
    const legacy = posted();
    const movement = { ...legacy.movements[0], revision: 3, category: 'Books' };
    const source = ledgerSchema.parse({ ...legacy, movements: [movement] });
    const corrected = editMovement(source, movementId, { amountMinor: '1500', category: null });

    expect(corrected.movements[0]).toMatchObject({
      revision: 4,
      movement: { amountMinor: '1500' },
      revisions: [{ revision: 3, movement: expense, category: 'Books' }],
    });
    expect(corrected.movements[0].category).toBeUndefined();
    expect(voidMovement(corrected, movementId).movements[0].revisions?.map(({ revision }) => revision)).toEqual([3, 4]);
  });

  it('categorizes, clears, and voids without losing history or counting void spending', () => {
    const categorized = categorizeMovement(posted(), movementId, 'Books');
    const voided = voidMovement(categorized, movementId);

    expect(categorizeMovement(categorized, movementId, null).movements[0].category).toBeUndefined();
    expect(ledgerSchema.parse(JSON.parse(JSON.stringify(voided))).movements[0]).toMatchObject({
      id: movementId,
      category: 'Books',
      revision: 2,
      voided: true,
    });
    expect(listMovements(voided, { accountId, category: 'Books', kind: 'expense', month: '2026-12' })).toHaveLength(1);
    expect(listMovements(voided, { month: '2027-01' })).toEqual([]);
    expect(listMovements(voided, { category: 'Travel' })).toEqual([]);
    expect(listMovements(voided, { kind: 'income' })).toEqual([]);
    expect(listMovements(voided, { accountId: savingsId })).toEqual([]);
    expect(categorySpending(categorized, accountId, 'Books', ['2026-12'])).toBe('1200');
    expect(categorySpending(voided, accountId, 'Books', ['2026-12'])).toBe('0');
    expect(summarize(voided, '2026-12')).toMatchObject({
      accounts: [{ balanceMinor: '10000' }, { balanceMinor: '2500' }],
      totals: [{ currency: 'MXN', incomeMinor: '0', expenseMinor: '0' }],
    });
    expect(() => editMovement(voided, movementId, { note: 'No' })).toThrow('movement_voided');
  });

  it('filters both transfer legs and reconciles edited and voided transfers', () => {
    const ledger = postMovement(accounts(), movementId, { ...expense, kind: 'transfer', destinationId: savingsId });
    const updated = editMovement(ledger, movementId, { amountMinor: '800' });

    expect(listMovements(updated, { accountId: savingsId, kind: 'transfer' })[0].id).toBe(movementId);
    expect(accountBalances(updated).map((account) => account.balanceMinor)).toEqual(['9200', '3300']);
    expect(accountBalances(voidMovement(updated, movementId)).map((account) => account.balanceMinor)).toEqual([
      '10000',
      '2500',
    ]);
  });

  it('replaces only the target monthly budget even when several months are used as its basis', () => {
    const line = { accountId, month: '2026-12', category: 'Books', basisMonths: ['2026-11'], limitMinor: '500' };
    const january = { ...line, month: '2027-01' };
    const next = setBudget(setBudget(accounts(), line), january);
    const updated = setBudget(next, { ...january, limitMinor: '600', basisMonths: ['2026-11', '2026-12'] });

    expect(updated.budgets).toEqual([line, { ...january, limitMinor: '600', basisMonths: ['2026-11', '2026-12'] }]);
    expect(() => setBudget(archiveAccount(updated, accountId), line)).toThrow('account_archived');
  });
});

describe('finance plans', () => {
  const today = '2027-01-04';
  const edit: FinanceOperation = { kind: 'edit_transaction', movementId, changes: { amountMinor: '300' } };
  const archive: FinanceOperation = { kind: 'archive_account', accountId };
  const add: FinanceOperation = { kind: 'add_account', account: checking };
  const voided: FinanceOperation = { kind: 'void_transaction', movementId };

  it('classifies edits without a date change by the stored month', () => {
    expect(classifyFinanceChange(posted('2026-12-01'), [edit], today)).toBe('daily');
    expect(classifyFinanceChange(posted('2027-01-31'), [edit], today)).toBe('daily');
    expect(classifyFinanceChange(posted('2026-11-30'), [edit], today)).toBe('sensitive');
    expect(classifyFinanceChange(posted('2027-02-01'), [edit], today)).toBe('sensitive');
    expect(classifyFinanceChange(posted('2024-01-01'), [{ ...edit, changes: { note: 'Updated' } }], today)).toBe(
      'daily',
    );
    expect(
      classifyFinanceChange(
        posted('2024-01-01'),
        [{ kind: 'categorize_transaction', movementId, category: 'Books' }],
        today,
      ),
    ).toBe('daily');
  });

  it.each([
    { originalDate: '2027-01-02', newDate: '2026-11-30', approval: 'sensitive' },
    { originalDate: '2026-11-30', newDate: '2027-01-02', approval: 'sensitive' },
    { originalDate: '2026-12-31', newDate: '2027-02-01', approval: 'sensitive' },
    { originalDate: '2027-02-01', newDate: '2027-01-02', approval: 'sensitive' },
    { originalDate: '2027-01-02', newDate: '2026-12-01', approval: 'daily' },
    { originalDate: '2026-12-31', newDate: '2027-01-31', approval: 'daily' },
  ])(
    'classifies moving a transaction from $originalDate to $newDate as $approval',
    ({ originalDate, newDate, approval }) => {
      const correction: FinanceOperation = { kind: 'edit_transaction', movementId, changes: { date: newDate } };

      expect(classifyFinanceChange(posted(originalDate), [correction], today)).toBe(approval);
    },
  );

  it('requires approval for archives, voids and all multi-write batches', () => {
    const ledger = posted();

    expect(classifyFinanceChange(ledger, [], today)).toBe('daily');
    expect(classifyFinanceChange(ledger, [add], today)).toBe('daily');
    expect(classifyFinanceChange(ledger, [{ kind: 'add_transaction', movement: expense }], today)).toBe('daily');
    expect(classifyFinanceChange(ledger, [{ kind: 'rename_account', accountId, name: 'Checking' }], today)).toBe(
      'daily',
    );
    expect(classifyFinanceChange(ledger, [archive], today)).toBe('sensitive');
    expect(classifyFinanceChange(ledger, [voided], today)).toBe('sensitive');
    expect(classifyFinanceChange(ledger, [add, edit], today)).toBe('sensitive');
  });

  it('classifies one monthly budget write as daily and any budget batch as sensitive', () => {
    const ledger = posted();
    const budget: FinanceOperation = {
      kind: 'set_budget',
      budget: {
        accountId,
        month: '2026-12',
        category: 'Books',
        basisMonths: ['2026-10', '2026-11'],
        limitMinor: '500',
      },
    };

    expect(classifyFinanceChange(ledger, [budget], today)).toBe('daily');
    expect(
      classifyFinanceChange(ledger, [budget, { ...budget, budget: { ...budget.budget, month: '2027-01' } }], today),
    ).toBe('sensitive');
    expect(
      classifyFinanceChange(ledger, [budget, { ...budget, budget: { ...budget.budget, category: 'Travel' } }], today),
    ).toBe('sensitive');
  });

  it('uses a canonical digest, preserves operation order and escapes misleading review characters', async () => {
    const plan = { requestId, operations: [archive, add, voided] };

    expect(changePlanSummary(plan)).toBe('Archive account × 1, Add account × 1, Void transaction × 1');
    expect(changePlanListing(plan)).toEqual([
      `Archive account {"accountId":"${accountId}"}`,
      'Add account {"account":{"name":"Synthetic checking","currency":"MXN","openingMinor":"10000"}}',
      `Void transaction {"movementId":"${movementId}"}`,
    ]);
    expect(
      changePlanListing({ requestId, operations: [{ ...add, account: { ...checking, name: 'A\u202eB' } }] })[0],
    ).toContain('A\\u202eB');
    const digest = await changePlanDigest(plan);

    await expect(
      changePlanDigest({ operations: [{ accountId, kind: 'archive_account' }, add, voided], requestId }),
    ).resolves.toBe(digest);

    await expect(changePlanDigest({ ...plan, operations: [add, archive, voided] })).resolves.not.toBe(digest);

    await expect(applyChangePlan(posted(), plan, '0'.repeat(64), () => crypto.randomUUID())).rejects.toThrow(
      'plan_changed',
    );
  });

  it('returns the original committed result on retry and rejects reuse with a different payload', async () => {
    const plan: ChangePlan = { requestId, operations: [add] };
    const digest = await changePlanDigest(plan);
    const initial = emptyLedger();
    const result = await applyChangePlan(initial, plan, digest, () => accountId);
    const saved = ledgerSchema.parse(JSON.parse(JSON.stringify(result.ledger)));
    const renamed = renameAccount(saved, accountId, 'Renamed');

    await expect(applyChangePlan(renamed, plan, digest, () => savingsId)).resolves.toEqual({
      ledger: renamed,
      results: [{ accountId }],
    });

    const changed = { ...plan, operations: [{ ...add, account: { ...checking, openingMinor: '1' } }] };

    const changedDigest = await changePlanDigest(changed);

    await expect(applyChangePlan(renamed, changed, changedDigest, () => savingsId)).rejects.toThrow('request_conflict');

    expect(initial.accounts).toEqual([]);
    expect(renamed.accounts).toHaveLength(1);
  });

  it('records a receipt for a no-op plan and reserves its request ID', async () => {
    const initial = posted();
    const operation: FinanceOperation = { kind: 'add_transaction', movementId, movement: expense };
    const plan = { requestId, operations: [operation] };
    const digest = await changePlanDigest(plan);
    const applied = await applyChangePlan(initial, plan, digest, () => savingsId);
    const single = await applyFinanceOperation(initial, operation, () => savingsId);
    const results = [{ movementId }];

    expect(single.ledger).toBe(initial);
    expect(applied).toEqual({ ledger: { ...initial, history: [{ requestId, digest, results }] }, results });
    expect(initial.history).toBeUndefined();

    const retry = await applyChangePlan(applied.ledger, plan, digest, () => savingsId);

    expect(retry.ledger).toBe(applied.ledger);
    expect(retry.results).toEqual(results);

    const changed = { ...plan, operations: [archive] };
    const changedDigest = await changePlanDigest(changed);

    await expect(applyChangePlan(retry.ledger, changed, changedDigest, () => savingsId)).rejects.toThrow(
      'request_conflict',
    );
  });

  it('lets later operations refer to records created in the same reviewed plan', async () => {
    const plan: ChangePlan = {
      requestId,
      operations: [
        { ...add, accountId },
        { kind: 'add_transaction', movementId, movement: expense },
        { kind: 'categorize_transaction', movementId, category: 'Books' },
      ],
    };
    const digest = await changePlanDigest(plan);
    const result = await applyChangePlan(emptyLedger(), plan, digest, () => {
      throw new Error('The plan supplies the identifiers.');
    });

    expect(result.results).toEqual([{ accountId }, { movementId }, { movementId }]);
    expect(accountBalances(result.ledger)[0].balanceMinor).toBe('8800');
    expect(result.ledger.movements[0]).toMatchObject({ id: movementId, category: 'Books', revision: 1 });
  });

  it('does not change the original ledger when a later operation fails', async () => {
    const initial = posted();
    const plan = { requestId, operations: [archive, { kind: 'add_transaction', movement: expense } as const] };

    const digest = await changePlanDigest(plan);

    await expect(applyChangePlan(initial, plan, digest, () => crypto.randomUUID())).rejects.toThrow('account_archived');

    expect(initial.accounts[0].archived).toBeUndefined();
    expect(initial.history).toBeUndefined();
  });
});
