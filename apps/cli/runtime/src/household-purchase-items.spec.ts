import { changeHouseholdLedger, createHouseholdLedger, type HouseholdLedger } from '@nive/household';
import { expect, it, vi } from 'vitest';

import { parseHouseholdArgs } from './household-cli';
import { writeHousehold } from './household-ledger';
import { queryHousehold } from './household-read';
import { householdBatch, householdOperations, type HouseholdOperation } from './household-protocol';
import type { Approve } from './vault-protocol';

const owner = { id: crypto.randomUUID(), name: 'Synthetic owner' };
const date = '2026-12-21';
const id = crypto.randomUUID();
const originalItem = { id: crypto.randomUUID(), name: 'Beans', quantity: '1.5', unit: 'kg', unitPriceMinor: '100' };
const newItem = { id: crypto.randomUUID(), name: 'Rice', quantity: '1' };
const empty = createHouseholdLedger('MXN', owner);
const purchase = { id, name: 'Synthetic market trip', date };
const open = changeHouseholdLedger(empty, { kind: 'create-purchase', value: { ...purchase, items: [originalItem] } });
const archived = changeHouseholdLedger(open, { kind: 'archive-purchase', id, archived: true });
const checked = changeHouseholdLedger(open, { kind: 'tick-purchase-item', id, itemId: originalItem.id, done: true });
const signal = new AbortController().signal;

function fixture(ledger: HouseholdLedger) {
  const snapshot = {
    scopeId: crypto.randomUUID(),
    tenantId: crypto.randomUUID(),
    revision: 1,
    generation: 1,
    epoch: 1,
    ledger,
    active: new Set([owner.id]),
    save: vi.fn(async (updated: HouseholdLedger) => {
      snapshot.ledger = updated;
      snapshot.revision += 1;
    }),
  };

  return { snapshot, load: async () => ({ ...snapshot }), approve: vi.fn<Approve>(async (digest) => digest) };
}

const add = { kind: 'add-purchase-item', id, item: newItem } as const;
const edit = {
  kind: 'edit-purchase-item',
  id,
  itemId: originalItem.id,
  changes: {
    name: 'Black beans',
    quantity: '2',
    unit: null,
    unitPriceMinor: '110',
  },
} as const;
const remove = { kind: 'remove-purchase-item', id, itemId: originalItem.id } as const;
const tick = { kind: 'tick-purchase-item', id, itemId: originalItem.id, done: true } as const;
const untick = { ...tick, done: false };
const archive = { kind: 'archive-purchase', id, archived: true } as const;
const restore = { ...archive, archived: false };

it.each([
  {
    action: 'item-add',
    fields: ['--item-id', newItem.id, '--name', newItem.name],
    operation: add,
    ledger: open,
    expected: {
      items: [
        { ...originalItem, done: false },
        { ...newItem, done: false },
      ],
    },
  },
  {
    action: 'item-edit',
    fields: [
      '--item-id',
      originalItem.id,
      '--name',
      'Black beans',
      '--quantity',
      '2',
      '--unit=',
      '--unit-price-minor',
      '110',
    ],
    operation: edit,
    ledger: checked,
    expected: {
      items: [{ id: originalItem.id, name: 'Black beans', quantity: '2', unitPriceMinor: '110', done: true }],
    },
  },
  {
    action: 'item-remove',
    fields: ['--item-id', originalItem.id],
    operation: remove,
    ledger: open,
    expected: { items: [] },
  },
  {
    action: 'item-tick',
    fields: ['--item-id', originalItem.id],
    operation: tick,
    ledger: open,
    expected: { items: [{ ...originalItem, done: true }] },
  },
  {
    action: 'item-untick',
    fields: ['--item-id', originalItem.id],
    operation: untick,
    ledger: checked,
    expected: { items: [{ ...originalItem, done: false }] },
  },
  { action: 'archive', fields: [], operation: archive, ledger: open, expected: { archived: true } },
  { action: 'restore', fields: [], operation: restore, ledger: archived, expected: { archived: false } },
])(
  'parses, reviews and applies purchase $action, then handles an exact retry',
  async ({ action, fields, operation, ledger, expected }) => {
    const { snapshot, load, approve } = fixture(ledger);
    const decline = vi.fn<Approve>(async () => undefined);

    await expect(parseHouseholdArgs(['purchase', action, '--id', id, ...fields])).resolves.toMatchObject({
      command: { command: { kind: 'household-write', operations: [operation] } },
    });

    await expect(writeHousehold(load, [operation], signal)).resolves.toEqual({ status: 'declined' });

    await expect(writeHousehold(load, [operation], signal, decline)).resolves.toEqual({ status: 'declined' });

    await expect(
      writeHousehold(load, [operation], signal, async (digest) => {
        snapshot.revision += 1;

        return digest;
      }),
    ).rejects.toThrow('plan_changed');

    expect(decline).toHaveBeenCalledOnce();
    expect(snapshot.save).not.toHaveBeenCalled();

    await expect(writeHousehold(load, [operation], signal, approve)).resolves.toMatchObject({ status: 'applied' });

    expect(snapshot.ledger.plannedPurchases?.[0]).toMatchObject(expected);

    if (operation.kind === 'edit-purchase-item') {
      expect(snapshot.ledger.plannedPurchases?.[0].items[0].unit).toBeUndefined();
    }

    if (operation.kind === 'remove-purchase-item') {
      await expect(writeHousehold(load, [operation], signal, approve)).rejects.toThrow(
        'household_purchase_item_unavailable',
      );
    } else {
      await expect(writeHousehold(load, [operation], signal, approve)).resolves.toMatchObject({ status: 'applied' });
    }

    expect(snapshot.save).toHaveBeenCalledOnce();
  },
);

it.each<HouseholdOperation>([add, edit, remove, tick, untick, archive, restore])(
  'rejects an unknown purchase for $kind',
  async (operation) => {
    const { load, approve, snapshot } = fixture(open);

    await expect(
      writeHousehold(load, [{ ...operation, id: crypto.randomUUID() } as HouseholdOperation], signal, approve),
    ).rejects.toThrow('household_purchase_unavailable');

    expect(approve).not.toHaveBeenCalled();
    expect(snapshot.save).not.toHaveBeenCalled();
  },
);

it('rejects unknown items, conflicting add values and changes to closed purchases', async () => {
  const { load, approve, snapshot } = fixture(open);

  for (const operation of [edit, remove, tick, untick]) {
    await expect(writeHousehold(load, [{ ...operation, itemId: newItem.id }], signal, approve)).rejects.toThrow(
      'household_purchase_item_unavailable',
    );
  }

  await expect(
    writeHousehold(load, [{ ...add, item: { ...newItem, id: originalItem.id } }], signal, approve),
  ).rejects.toThrow('household_purchase_item_conflict');

  await expect(
    writeHousehold(async () => ({ ...snapshot, ledger: archived }), [tick], signal, approve),
  ).rejects.toThrow('household_purchase_unavailable');

  expect(approve).not.toHaveBeenCalled();
  expect(snapshot.save).not.toHaveBeenCalled();
});

it.each([
  { kind: 'add-purchase-item', input: { ...add, item: { ...newItem, quantity: '0' } } },
  { kind: 'edit-purchase-item', input: { ...edit, changes: {} } },
  { kind: 'edit-purchase-item', input: { ...edit, changes: { unitPriceMinor: '1.20' } } },
  { kind: 'remove-purchase-item', input: { ...remove, itemId: 'invalid' } },
  { kind: 'tick-purchase-item', input: { ...tick, done: 'true' } },
  { kind: 'archive-purchase', input: { ...restore, archived: 'false' } },
] as const)('rejects invalid $kind inputs', ({ kind, input }) => {
  expect(householdOperations[kind].safeParse(input).success).toBe(false);
});

it.each(['150', '149'])(
  'records ticked priced items only when their total fits the actual amount %s',
  async (amountMinor) => {
    const { load, snapshot, approve } = fixture(empty);
    const expenseId = crypto.randomUUID();
    const create = { kind: 'create-purchase', value: { ...purchase, items: [originalItem] } };
    const buy = { kind: 'record-purchase', id, date, expenseId, payerId: owner.id, amountMinor };
    const addPriced = { ...add, item: { ...newItem, id: crypto.randomUUID(), unitPriceMinor: '200' } };
    const tickUnpriced = { ...tick, itemId: newItem.id };

    await expect(
      writeHousehold(load, householdBatch.parse([create, tickUnpriced, add]), signal, approve),
    ).rejects.toThrow('household_purchase_item_unavailable');

    expect(snapshot.save).not.toHaveBeenCalled();

    await writeHousehold(
      load,
      householdBatch.parse([create, add, tickUnpriced, addPriced, tick, buy, archive, restore]),
      signal,
      approve,
    );

    expect(approve).toHaveBeenCalledOnce();
    expect(snapshot.save).toHaveBeenCalledOnce();
    expect(snapshot.ledger.plannedPurchases?.[0]).toMatchObject({ expenseId, archived: false });
    expect(snapshot.ledger.expenses[0].items).toEqual(
      amountMinor === '150'
        ? [{ name: 'Beans', quantity: '1.5', unitPriceMinor: '100', amountMinor: '150' }]
        : undefined,
    );
  },
);

it('accepts category-only edits and reports their effective category', async () => {
  const { load, approve } = fixture(open);
  const choice = { ...edit, changes: { category: 'future-goods' } };

  await expect(
    parseHouseholdArgs([
      'purchase',
      'item-edit',
      '--id',
      id,
      '--item-id',
      originalItem.id,
      '--category',
      'future-goods',
    ]),
  ).resolves.toMatchObject({ command: { command: { operations: [choice] } } });

  await writeHousehold(load, [householdOperations['edit-purchase-item'].parse(choice)], signal, approve);

  const setSnapshot = await load();

  expect(queryHousehold(setSnapshot, { query: 'purchase-plan', date })).toMatchObject({
    data: {
      purchases: [
        { items: [{ category: 'future-goods', effectiveCategory: 'uncategorized', categoryExplicit: true }] },
      ],
    },
  });

  await writeHousehold(load, [{ ...choice, changes: { category: 'automatic' } }], signal, approve);

  const clearedSnapshot = await load();

  expect(queryHousehold(clearedSnapshot, { query: 'purchase-plan', date })).toMatchObject({
    data: { purchases: [{ items: [{ effectiveCategory: 'pantry', categoryExplicit: false }] }] },
  });
  expect(clearedSnapshot.ledger.plannedPurchases?.[0].items[0]).not.toHaveProperty('category');
  expect(approve).toHaveBeenCalledTimes(2);
});
