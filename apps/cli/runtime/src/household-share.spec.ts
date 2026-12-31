import { addAccount, editMovement, emptyLedger, postMovement, voidMovement, type Ledger } from '@nive/finance';
import {
  changeHouseholdLedger,
  createHouseholdLedger,
  householdEntryLimit,
  HouseholdStorageLimit,
  prepareHouseholdCopies,
  type HouseholdLedger,
} from '@nive/household';
import { expect, it, vi } from 'vitest';

import { parseFinanceArgs } from './finance-cli';
import { queryPersonal } from './vault-ledger-queries';
import { householdShareInput, type HouseholdShareInput } from './household-protocol';
import { shareHouseholdExpenses } from './household-share';
import type { Approve } from './vault-protocol';

const scope = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const member = { id: crypto.randomUUID(), name: 'Synthetic member' };
const accountId = crypto.randomUUID();
const movementId = crypto.randomUUID();
const secondId = crypto.randomUUID();
const receivingId = crypto.randomUUID();
const date = '2026-12-10';
const movement = { kind: 'expense', accountId, amountMinor: '550', date, note: 'Synthetic groceries' } as const;
const items = [{ name: 'Synthetic beans', quantity: '1', amountMinor: '500', category: 'Food' }];
const expenses = postMovement(
  postMovement(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic wallet', currency: 'MXN', openingMinor: '0' }),
    movementId,
    movement,
  ),
  secondId,
  { ...movement, note: '' },
);
const householdLedger = changeHouseholdLedger(
  { ...createHouseholdLedger('MXN', owner), members: [owner, member] },
  {
    kind: 'add-account',
    value: { id: receivingId, name: 'Synthetic joint cash', openingMinor: '0', openingDate: date },
  },
);
const accept: Approve = async (digest) => digest;
const command = { movementIds: [movementId, secondId], kind: 'expense', account: 'Synthetic label' } as const;

function fixture(personal = expenses, household = householdLedger) {
  const state = {
    personal,
    household,
    personalRevision: 5,
    householdRevision: 7,
    scopeId: scope.scopeId,
    memberId: member.id,
  };
  const personalTarget = { tenantId: crypto.randomUUID(), scopeId: crypto.randomUUID() };
  const writes = {
    personal: vi.fn(async (ledger: Ledger) => {
      state.personal = structuredClone(ledger);
      state.personalRevision++;
    }),
    household: vi.fn(async (ledger: HouseholdLedger) => {
      state.household = structuredClone(ledger);
      state.householdRevision++;
    }),
  };
  const loaders = () => ({
    loadPersonal: async () => ({
      ...personalTarget,
      generation: 1,
      epoch: 1,
      ledger: state.personal,
      revision: state.personalRevision,
      save: writes.personal,
    }),
    loadHousehold: async () => ({
      ...scope,
      scopeId: state.scopeId,
      generation: 2,
      epoch: 1,
      ledger: state.household,
      revision: state.householdRevision,
      memberId: state.memberId,
      save: writes.household,
    }),
  });
  const run = (
    input: HouseholdShareInput = { ...command, movementIds: [...command.movementIds] },
    approve = accept,
    signal = new AbortController().signal,
  ) => shareHouseholdExpenses(input, loaders(), signal, approve);

  return { state, writes, run, accept };
}

it('reviews every exact copy in one approval before saving any ledger and links the same IDs', async () => {
  const { run, state, writes } = fixture(editMovement(expenses, movementId, { items }));
  const approve = vi.fn<Approve>(async (digest, _signal, review) => {
    expect(writes.personal).not.toHaveBeenCalled();
    expect(writes.household).not.toHaveBeenCalled();
    expect(review).toMatchObject({ scopeId: scope.scopeId, revision: 7, personal: { revision: 5 } });
    expect(review?.lines).toHaveLength(5);

    for (const text of [
      'Household members',
      movementId,
      secondId,
      'Synthetic groceries',
      'Shared expense',
      '550',
      date,
      'Synthetic wallet',
      'Synthetic label',
      'Synthetic beans',
    ]) {
      expect(review?.lines.join('\n')).toContain(text);
    }

    return digest;
  });

  await expect(run(undefined, approve)).resolves.toMatchObject({
    status: 'applied',
    data: { results: [{ movementId }, { movementId: secondId }] },
  });

  expect(approve).toHaveBeenCalledOnce();
  expect(writes.personal).toHaveBeenCalledTimes(2);
  expect(writes.household).toHaveBeenCalledOnce();
  expect(state.household.expenses).toMatchObject([
    { payerId: member.id, date, amountMinor: '550', account: 'Synthetic label', description: 'Synthetic groceries' },
    { payerId: member.id, description: 'Shared expense' },
  ]);
  expect(state.household.expenses[0].items).toEqual([{ name: 'Synthetic beans', quantity: '1', amountMinor: '500' }]);
  expect(
    state.personal.movements.map(({ householdLink, pendingHouseholdCopy }) => ({
      householdLink,
      pendingHouseholdCopy,
    })),
  ).toEqual(
    state.household.expenses.map(({ id }) => ({
      householdLink: { ...scope, kind: 'expense', entryId: id },
      pendingHouseholdCopy: undefined,
    })),
  );

  await expect(queryPersonal(state.personal, { query: 'transactions', filters: {} })).resolves.toMatchObject({
    data: { transactions: [{ householdLink: { kind: 'expense' } }, { householdLink: { kind: 'expense' } }] },
  });

  await expect(run()).rejects.toThrow('household_copy_already_shared');
});

it('records a contribution as the signed-in member with an optional receiving account', async () => {
  const { state, run } = fixture();

  await run({ kind: 'contribution', movementIds: [movementId], accountId: receivingId });

  expect(state.household.contributions).toEqual([
    {
      id: expect.any(String),
      memberId: member.id,
      date,
      amountMinor: '550',
      note: movement.note,
      accountId: receivingId,
    },
  ]);
  expect(state.personal.movements[0].householdLink).toEqual({
    ...scope,
    kind: 'contribution',
    entryId: state.household.contributions[0].id,
  });
});

it('reviews a batch larger than ordinary Household edits when there is room', async () => {
  const movementIds = Array.from({ length: 21 }, () => crypto.randomUUID());
  const personal = movementIds.reduce((ledger, id) => postMovement(ledger, id, movement), expenses);
  const { run, state, writes } = fixture(personal);
  const approve = vi.fn(accept);

  await run(householdShareInput.parse({ movementIds, kind: 'expense' }), approve);

  expect(approve).toHaveBeenCalledOnce();
  expect(writes.household).toHaveBeenCalledOnce();
  expect(state.household.expenses).toHaveLength(movementIds.length);
});

it.each(['personalRevision', 'householdRevision', 'memberId', 'scopeId'] as const)(
  'does not write if %s changes while the review is open',
  async (field) => {
    const { run, state, writes } = fixture();

    await expect(
      run(undefined, async (digest) => {
        const previous = state[field];

        Object.assign(state, { [field]: typeof previous === 'number' ? previous + 1 : crypto.randomUUID() });

        return digest;
      }),
    ).rejects.toThrow('plan_changed');

    expect(writes.personal).not.toHaveBeenCalled();
    expect(writes.household).not.toHaveBeenCalled();
  },
);

it('requires the reviewed digest and leaves both vaults untouched on decline or cancellation', async () => {
  const { run, writes } = fixture();
  const controller = new AbortController();

  await expect(run(undefined, async () => undefined)).resolves.toEqual({ status: 'declined' });

  await expect(run(undefined, async () => '0'.repeat(64))).rejects.toThrow('plan_changed');

  await expect(
    run(
      undefined,
      async (digest) => {
        controller.abort();

        return digest;
      },
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });

  expect(writes.personal).not.toHaveBeenCalled();
  expect(writes.household).not.toHaveBeenCalled();
});

it.each([
  'reserve rejected',
  'reserve acknowledged late',
  'Household rejected',
  'Household acknowledged late',
  'before link',
  'link acknowledged late',
] as const)('resumes with durable ledger state after %s', async (phase) => {
  const { run, state, writes } = fixture();
  const disconnected = new Error('synthetic connection lost');
  const savePersonal = writes.personal.getMockImplementation()!;
  const saveHousehold = writes.household.getMockImplementation()!;

  switch (phase) {
    case 'reserve rejected':
      writes.personal.mockRejectedValueOnce(disconnected);
      break;
    case 'reserve acknowledged late':
      writes.personal.mockImplementationOnce(async (ledger) => {
        await savePersonal(ledger);

        throw disconnected;
      });
      break;
    case 'Household rejected':
      writes.household.mockRejectedValueOnce(disconnected);
      break;
    case 'Household acknowledged late':
      writes.household.mockImplementationOnce(async (ledger) => {
        await saveHousehold(ledger);

        throw disconnected;
      });
      break;
    case 'before link':
      writes.personal.mockImplementationOnce(savePersonal).mockRejectedValueOnce(disconnected);
      break;
    case 'link acknowledged late':
      writes.personal.mockImplementationOnce(savePersonal).mockImplementationOnce(async (ledger) => {
        await savePersonal(ledger);

        throw disconnected;
      });
      break;
  }

  await expect(run()).rejects.toThrow(disconnected);

  const pending = state.personal.movements.map(({ pendingHouseholdCopy }) => pendingHouseholdCopy?.entryId);

  // Start a new invocation with fresh loaders and only the two persisted ledgers for progress.
  if (phase === 'link acknowledged late') {
    await expect(run()).rejects.toThrow('household_copy_already_shared');
  } else {
    await expect(run()).resolves.toMatchObject({ status: 'applied' });
  }

  expect(state.household.expenses).toHaveLength(2);

  for (const [index, entry] of state.household.expenses.entries()) {
    expect(state.personal.movements[index].householdLink).toEqual({ ...scope, kind: 'expense', entryId: entry.id });

    if (pending[index]) {
      expect(entry.id).toBe(pending[index]);
    }
  }
});

it('reuses app reservations and releases only new reservations after a definite Household write rejection', async () => {
  const selected = new Map([[movementId, 'expense' as const]]);
  const reserved = prepareHouseholdCopies(expenses, scope, 'MXN', selected);
  const pending = reserved.movements[0].pendingHouseholdCopy!;
  const { run, state, writes } = fixture(reserved);

  await expect(queryPersonal(reserved, { query: 'transactions', filters: {} })).resolves.toMatchObject({
    data: { transactions: [{ pendingHouseholdCopy: pending }, {}] },
  });

  writes.household.mockRejectedValueOnce(new HouseholdStorageLimit());

  await expect(run()).rejects.toThrow('household_storage_limit');

  expect(state.personal.movements[0].pendingHouseholdCopy).toEqual(pending);
  expect(state.personal.movements[1].pendingHouseholdCopy).toBeUndefined();
  expect(state.household.expenses).toHaveLength(0);

  await run();

  expect(state.household.expenses[0].id).toBe(pending.entryId);
});

it('revalidates a fresh Household revision after reserving and releases the unposted reservations', async () => {
  const { run, state, writes } = fixture();
  const save = writes.personal.getMockImplementation()!;

  writes.personal.mockImplementationOnce(async (ledger) => {
    await save(ledger);

    state.householdRevision++;
  });

  await expect(run()).rejects.toThrow('plan_changed');

  expect(writes.household).not.toHaveBeenCalled();
  expect(state.personal.movements.every(({ pendingHouseholdCopy }) => !pendingHouseholdCopy)).toBe(true);
});

it.each([
  {
    name: 'missing movement',
    error: 'household_copy_unavailable',
    input: { kind: 'expense', movementIds: [crypto.randomUUID()] },
  },
  { name: 'voided expense', error: 'household_copy_unavailable', personal: voidMovement(expenses, movementId) },
  { name: 'different currency', error: 'household_copy_currency', household: { ...householdLedger, currency: 'USD' } },
  {
    name: 'contribution with items',
    error: 'household_copy_unavailable',
    personal: editMovement(expenses, movementId, { items }),
    input: { kind: 'contribution', movementIds: [movementId] },
  },
  {
    name: 'unknown receiving account',
    error: 'household_account_unavailable',
    input: { kind: 'contribution', movementIds: [movementId], accountId: crypto.randomUUID() },
  },
  {
    name: 'archived receiving account',
    error: 'household_account_unavailable',
    household: {
      ...householdLedger,
      accounts: householdLedger.accounts!.map((account) => ({ ...account, archived: true })),
    },
    input: { kind: 'contribution', movementIds: [movementId], accountId: receivingId },
  },
  {
    name: 'account opening after transaction',
    error: 'household_account_before_opening',
    household: {
      ...householdLedger,
      accounts: householdLedger.accounts!.map((account) => ({ ...account, openingDate: '2026-12-11' })),
    },
    input: { kind: 'contribution', movementIds: [movementId], accountId: receivingId },
  },
  {
    name: 'full Household',
    error: 'household_capacity_full',
    household: {
      ...householdLedger,
      expenses: Array.from({ length: householdEntryLimit }, () => ({
        id: crypto.randomUUID(),
        payerId: member.id,
        description: 'Synthetic expense',
        date,
        amountMinor: '1',
      })),
    },
  },
  {
    name: 'different pending kind',
    error: 'household_copy_pending',
    personal: prepareHouseholdCopies(expenses, scope, 'MXN', new Map([[movementId, 'contribution']])),
  },
  {
    name: 'different pending Household',
    error: 'household_copy_pending',
    personal: prepareHouseholdCopies(
      expenses,
      { ...scope, scopeId: crypto.randomUUID() },
      'MXN',
      new Map([[movementId, 'expense']]),
    ),
  },
])('rejects $name before review or writes', async ({ error, household, input, personal }) => {
  const { run, writes } = fixture(personal, household as HouseholdLedger | undefined);
  const approve = vi.fn<Approve>();

  await expect(run(input as HouseholdShareInput | undefined, approve)).rejects.toThrow(error);

  expect(approve).not.toHaveBeenCalled();
  expect(writes.personal).not.toHaveBeenCalled();
  expect(writes.household).not.toHaveBeenCalled();
});

it('validates share inputs and CLI flags without accepting a caller-selected member', () => {
  expect(
    parseFinanceArgs([
      'tx',
      'share',
      '--id',
      movementId,
      '--id',
      secondId,
      '--scope',
      scope.scopeId,
      '--kind',
      'expense',
      '--account-label',
      'Synthetic label',
    ]),
  ).toMatchObject({
    json: false,
    share: { ...command, scopeId: scope.scopeId },
  });
  expect(
    parseFinanceArgs(['tx', 'share', '--id', movementId, '--kind', 'contribution', '--receiving-account', receivingId]),
  ).toMatchObject({
    share: { kind: 'contribution', movementIds: [movementId], accountId: receivingId },
  });
  expect(() =>
    parseFinanceArgs(['tx', 'share', '--id', movementId, '--kind', 'expense', '--member', member.id]),
  ).toThrow();
  expect(householdShareInput.safeParse({ ...command, memberId: member.id }).success).toBe(false);
  expect(householdShareInput.safeParse({ ...command, accountId: receivingId }).success).toBe(false);
  expect(householdShareInput.safeParse({ ...command, movementIds: [movementId, movementId] }).success).toBe(false);
});

it('parses the CLI withdrawal as a reviewed Personal plan', () => {
  const requestId = crypto.randomUUID();

  expect(parseFinanceArgs(['tx', 'mark-household-withdrawal', '--id', movementId, '--request-id', requestId])).toEqual({
    json: false,
    planOut: undefined,
    plan: { requestId, operations: [{ kind: 'mark_household_withdrawal', movementId }] },
  });
});
