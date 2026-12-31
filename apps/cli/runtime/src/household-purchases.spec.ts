import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs } from './household-cli';
import { queryHousehold, writeHousehold } from './household-ledger';
import { householdOperations, type HouseholdOperation } from './household-protocol';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const today = '2028-02-29';
const signal = new AbortController().signal;
const expense = {
  id: crypto.randomUUID(),
  date: today,
  description: 'Synthetic expense',
  payerId: owner.id,
  amountMinor: '250',
};

function exampleSnapshot() {
  return {
    tenantId: crypto.randomUUID(),
    scopeId: crypto.randomUUID(),
    revision: 2,
    generation: 1,
    epoch: 1,
    ledger: changeHouseholdLedger(createHouseholdLedger('MXN', owner), { kind: 'add-expense', value: expense }),
    active: new Set([owner.id]),
    save: vi.fn<(ledger: HouseholdLedger) => Promise<void>>().mockResolvedValue(undefined),
  };
}

it('approves an entire half-month of purchases once and persists the reviewed defaults', async () => {
  const snapshot = exampleSnapshot();
  const operations = Array.from({ length: 24 }, (_, index): HouseholdOperation => ({
    kind: 'create-purchase',
    value: {
      id: crypto.randomUUID(),
      date: index % 2 === 0 ? '2028-02-17' : '2028-02-28',
      name: `Synthetic purchase ${index}`,
      group: 'Groceries',
      items: [{ id: crypto.randomUUID(), name: 'Beans', unitPriceMinor: '100' }],
    },
  }));
  const approve = vi.fn(async (digest: string) => digest);

  await expect(writeHousehold(async () => snapshot, operations, signal, approve)).resolves.toMatchObject({
    status: 'applied',
  });

  expect(approve).toHaveBeenCalledTimes(1);
  expect(snapshot.save).toHaveBeenCalledTimes(1);
  const ledger = snapshot.save.mock.calls[0][0];

  expect(ledger.plannedPurchases).toHaveLength(24);
  expect(queryHousehold({ ...snapshot, ledger }, { query: 'purchase-plan', date: '2028-02-29' })).toMatchObject({
    data: { period: { end: '2028-02-29' }, groups: [{ group: 'Groceries', estimateMinor: '2400' }], leftMinor: '2400' },
  });
  expect(ledger.plannedPurchases?.[0].items).toMatchObject([{ quantity: '1', done: false }]);
});

it('reads pending payments with an explicit date or local today', async () => {
  const snapshot = exampleSnapshot();
  const purchaseId = crypto.randomUUID();

  snapshot.ledger = changeHouseholdLedger(snapshot.ledger, {
    kind: 'create-purchase',
    value: { id: purchaseId, date: '2027-01-06', name: 'Synthetic market' },
  });

  await expect(parseHouseholdArgs(['to-pay', '--date', '2026-12-30', '--json'])).resolves.toMatchObject({
    json: true,
    command: { command: { kind: 'household-read', read: { query: 'to-pay', date: '2026-12-30' } } },
  });

  await expect(parseHouseholdArgs(['to-pay'])).resolves.toMatchObject({
    command: { command: { kind: 'household-read', read: { query: 'to-pay' } } },
  });

  await expect(parseHouseholdArgs(['to-pay', '--date', '2026-02-30'])).rejects.toThrow();

  expect(queryHousehold(snapshot, { query: 'to-pay', date: '2026-12-30' })).toMatchObject({
    status: 'ok',
    data: {
      currency: 'MXN',
      current: { period: { end: '2026-12-31' }, items: [], totalMinor: '0', withoutAmount: 0 },
      next: {
        period: { start: '2027-01-01' },
        items: [{ kind: 'purchase', id: purchaseId, name: 'Synthetic market' }],
        totalMinor: '0',
        withoutAmount: 1,
      },
    },
  });
  vi.useFakeTimers({ toFake: ['Date'] });

  try {
    vi.setSystemTime(new Date(2027, 0, 7, 12));

    expect(queryHousehold(snapshot, { query: 'to-pay' })).toMatchObject({
      data: { current: { period: { start: '2027-01-01' }, items: [{ id: purchaseId }] } },
    });
  } finally {
    vi.useRealTimers();
  }
});

it('rejects a reviewed record after the purchase is ticked in another revision', async () => {
  const snapshot = exampleSnapshot();
  const id = crypto.randomUUID();
  const item = { id: crypto.randomUUID(), name: 'Beans', quantity: '1' };
  const ledger = changeHouseholdLedger(snapshot.ledger, {
    kind: 'create-purchase',
    value: { id, date: today, name: 'Synthetic purchase', items: [item] },
  });
  const ticked = changeHouseholdLedger(ledger, { kind: 'tick-purchase-item', id, itemId: item.id, done: true });
  const load = vi
    .fn()
    .mockResolvedValueOnce({ ...snapshot, ledger })
    .mockResolvedValueOnce({ ...snapshot, revision: snapshot.revision + 1, ledger: ticked });

  await expect(
    writeHousehold(
      load,
      [
        {
          kind: 'record-purchase',
          id,
          expenseId: crypto.randomUUID(),
          payerId: owner.id,
          date: today,
          amountMinor: '300',
        },
      ],
      signal,
      async (digest) => digest,
    ),
  ).rejects.toThrow('plan_changed');

  expect(snapshot.save).not.toHaveBeenCalled();
  expect(ticked.plannedPurchases?.[0].items[0].done).toBe(true);
});

it('accepts a group and expense items in Household tools', async () => {
  const args = ['expense', 'edit', '--id', expense.id, '--group', 'Groceries'];

  await expect(parseHouseholdArgs(args)).resolves.toMatchObject({
    command: { command: { operations: [{ changes: { group: 'Groceries' } }] } },
  });

  await expect(parseHouseholdArgs(['purchase', 'plan', '--date', today])).resolves.toMatchObject({
    command: { command: { read: { query: 'purchase-plan', date: today } } },
  });

  expect(
    householdOperations['add-expense'].safeParse({
      kind: 'add-expense',
      value: { ...expense, group: 'Groceries', items: [] },
    }).success,
  ).toBe(true);

  const snapshot = exampleSnapshot();

  await expect(
    writeHousehold(
      async () => snapshot,
      [{ kind: 'edit-expense', id: expense.id, changes: { group: 'Groceries' } }],
      signal,
    ),
  ).resolves.toEqual({ status: 'declined' });

  expect(snapshot.save).not.toHaveBeenCalled();
});

it('reviews a purchase deletion and retains the linked expense', async () => {
  const snapshot = exampleSnapshot();
  const id = crypto.randomUUID();
  const planned = changeHouseholdLedger(snapshot.ledger, {
    kind: 'create-purchase',
    value: { id, date: today, name: 'Synthetic purchase' },
  });
  const ledger = changeHouseholdLedger(planned, {
    kind: 'record-purchase',
    id,
    date: today,
    payerId: owner.id,
    expenseId: crypto.randomUUID(),
    amountMinor: '100',
  });
  const parsed = await parseHouseholdArgs(['purchase', 'delete', '--id', id]);

  expect(parsed.command.command).toMatchObject({ operations: [{ kind: 'delete-purchase', id }] });

  const approve = vi.fn(async (digest: string) => digest);

  await expect(
    writeHousehold(async () => ({ ...snapshot, ledger }), [{ kind: 'delete-purchase', id }], signal, approve),
  ).resolves.toMatchObject({ status: 'applied' });

  expect(approve).toHaveBeenCalledTimes(1);
  expect(snapshot.save.mock.calls[0][0]).toMatchObject({ plannedPurchases: [], expenses: ledger.expenses });
});

it('reviews the account label when recording a planned purchase and reuses the expense on retry', async () => {
  const snapshot = exampleSnapshot();
  const id = crypto.randomUUID();
  const ledger = changeHouseholdLedger(snapshot.ledger, {
    kind: 'create-purchase',
    value: { id, date: today, name: 'Synthetic purchase' },
  });
  const expenseId = crypto.randomUUID();
  const { command } = await parseHouseholdArgs([
    'purchase',
    'record',
    '--id',
    id,
    '--expense-id',
    expenseId,
    '--date',
    today,
    '--payer',
    owner.id,
    '--amount-minor',
    '500',
    '--account',
    'Card',
  ]);

  expect(command.command).toMatchObject({ operations: [{ kind: 'record-purchase', expenseId, account: 'Card' }] });

  const operation = {
    kind: 'record-purchase',
    id,
    expenseId,
    payerId: owner.id,
    date: today,
    amountMinor: '500',
    account: 'Card',
  } as const;
  const approve = vi.fn<NonNullable<Parameters<typeof writeHousehold>[3]>>(async (digest) => digest);

  await writeHousehold(async () => ({ ...snapshot, ledger }), [operation], signal, approve);

  expect(approve.mock.calls[0][2]?.lines).toContain('Account label visible to Household members: Card');

  const saved = snapshot.save.mock.calls[0][0];

  expect(saved.expenses.at(-1)).toMatchObject({ id: expenseId, account: 'Card' });

  await expect(
    writeHousehold(async () => ({ ...snapshot, ledger: saved }), [operation], signal),
  ).resolves.toMatchObject({
    status: 'applied',
  });

  expect(snapshot.save).toHaveBeenCalledOnce();
});

it('requires review of a shared account label and allows a later edit to clear it', async () => {
  const snapshot = exampleSnapshot();
  const operations = [
    { kind: 'add-expense', value: { ...expense, id: crypto.randomUUID(), account: 'Card' } },
  ] as const;
  const load = async () => snapshot;

  await expect(writeHousehold(load, [...operations], signal, undefined, { today })).resolves.toEqual({
    status: 'declined',
  });

  expect(snapshot.save).not.toHaveBeenCalled();

  const approve = vi.fn<NonNullable<Parameters<typeof writeHousehold>[3]>>(async (digest) => digest);

  await writeHousehold(load, [...operations], signal, approve, { today });

  expect(approve.mock.calls[0][2]?.lines).toContain('Account label visible to Household members: Card');
  const saved = snapshot.save.mock.calls[0][0];

  expect(saved.expenses.at(-1)).toEqual(operations[0].value);

  const edit = { kind: 'edit-expense', id: operations[0].value.id, changes: { account: null } } as const;

  await expect(parseHouseholdArgs(['expense', 'edit', '--id', edit.id, '--account', ''])).resolves.toMatchObject({
    command: { command: { operations: [edit] } },
  });

  await writeHousehold(async () => ({ ...snapshot, ledger: saved }), [edit], signal, approve, { today });

  expect(snapshot.save.mock.calls[1][0].expenses.at(-1)?.account).toBeUndefined();
});
