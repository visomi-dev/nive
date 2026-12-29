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

it('accepts a group in expense tools while keeping expense items read-only', async () => {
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
  ).toBe(false);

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
