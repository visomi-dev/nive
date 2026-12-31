import { describe, expect, it } from 'vitest';

import {
  applyChangePlan,
  applyFinanceOperation,
  changePlanDigest,
  classifyFinanceChange,
  type FinanceOperation,
} from './change-plan';
import {
  archiveAccount,
  addAccount,
  editMovement,
  emptyLedger,
  ledgerSchema,
  setBudget,
  voidMovement,
  type Ledger,
} from './ledger';
import { personalLedgerIndexText, splitPersonalLedger } from './personal-ledger-codec';
import { shoppingListsView, shoppingSuggestions } from './shopping';

const accountId = '10000000-0000-4000-8000-000000000001';
const listId = '10000000-0000-4000-8000-000000000002';
const firstId = '10000000-0000-4000-8000-000000000003';
const secondId = '10000000-0000-4000-8000-000000000004';
const movementId = '10000000-0000-4000-8000-000000000005';
const requestId = '10000000-0000-4000-8000-000000000006';
const today = '2026-12-08';
const create = {
  kind: 'create_shopping_list',
  listId,
  list: { accountId, name: 'Synthetic shop', category: 'Books' },
} as const;
const purchase = {
  kind: 'record_purchase',
  listId,
  itemIds: [firstId],
  amountMinor: '2400',
  date: today,
  movementId,
} satisfies FinanceOperation;
const newId = () => {
  throw new Error('unexpected_id');
};

async function apply(ledger: Ledger, operation: FinanceOperation) {
  const result = await applyFinanceOperation(ledger, operation, newId, today);

  return result.ledger;
}

function budgetedLedger() {
  return setBudget(
    addAccount(emptyLedger(), accountId, { name: 'Synthetic cash', currency: 'MXN', openingMinor: '0' }),
    {
      accountId,
      category: 'Books',
      periodKind: 'weekly',
      periodStart: '2026-12-07',
      limitMinor: '5000',
      basisMonths: [],
    },
  );
}

async function withList() {
  const ledger = await apply(budgetedLedger(), create);
  const withFirst = await apply(ledger, {
    kind: 'update_shopping_list',
    listId,
    change: { action: 'add_item', itemId: firstId, item: { name: 'Notebook', estimateMinor: '2100' } },
  });

  return apply(withFirst, {
    kind: 'update_shopping_list',
    listId,
    change: { action: 'add_item', itemId: secondId, item: { name: 'Pencil', estimateMinor: '500' } },
  });
}

describe('shopping lists', () => {
  it('includes the existing budget deficit with or without pending items', async () => {
    const ledger = await withList();
    const overspent = await apply(ledger, { ...purchase, amountMinor: '6000' });
    const [remaining] = shoppingListsView(overspent, today);
    const completed = await apply(ledger, { ...purchase, itemIds: [firstId, secondId], amountMinor: '6000' });

    expect(remaining.budget?.availableMinor).toBe('-1000');
    expect(remaining.estimateDifferenceMinor).toBe('1500');
    expect(shoppingListsView(completed, today)[0].estimateDifferenceMinor).toBe('1000');
  });

  it('reads a version 2 ledger without shopping lists', () => {
    const ledger = ledgerSchema.parse({ version: 2, accounts: [], movements: [] });

    expect(ledger.shoppingLists).toBeUndefined();
    expect(shoppingListsView(ledger, today)).toEqual([]);
    expect(shoppingSuggestions(ledger)).toEqual([]);
  });

  it('posts one expense for a partial purchase and updates only the matching current budget', async () => {
    const ledger = await withList();

    expect(shoppingListsView(ledger, today)[0]).toMatchObject({
      estimateMinor: '2600',
      estimateDifferenceMinor: '-2400',
      budget: { availableMinor: '5000', period: { kind: 'weekly', start: '2026-12-07' } },
    });
    expect(shoppingListsView(ledger, '2026-12-14')[0]).toMatchObject({ estimateDifferenceMinor: null });
    expect(ledger.movements).toEqual([]);

    const purchased = await apply(ledger, purchase);

    expect(purchased.movements).toEqual([
      {
        id: movementId,
        movement: { kind: 'expense', accountId, amountMinor: '2400', date: today, note: '' },
        category: 'Books',
      },
    ]);
    expect(shoppingListsView(purchased, today)[0]).toMatchObject({
      pendingItems: [{ id: secondId }],
      estimateMinor: '500',
      budget: { availableMinor: '2600' },
      purchases: [{ movement: { id: movementId }, items: [{ id: firstId }] }],
    });
    expect(shoppingSuggestions(purchased, 'note')).toEqual([{ name: 'Notebook', currency: 'MXN' }]);

    await expect(apply(purchased, purchase)).rejects.toThrow('shopping_item_purchased');

    await expect(apply(purchased, { ...purchase, itemIds: [secondId] })).rejects.toThrow('movement_conflict');
  });

  it('reflects a movement correction, then returns items and budget availability when the movement is void', async () => {
    const before = await withList();
    const ledger = await apply(before, { ...purchase, itemIds: [firstId, secondId], amountMinor: '2401' });
    const corrected = editMovement(ledger, movementId, { amountMinor: '2600' });

    expect(shoppingSuggestions(ledger)).toEqual([
      { name: 'Notebook', currency: 'MXN' },
      { name: 'Pencil', currency: 'MXN' },
    ]);
    expect(shoppingListsView(corrected, today)[0]).toMatchObject({
      pendingItems: [],
      budget: { availableMinor: '2400' },
      purchases: [{ movement: { movement: { amountMinor: '2600' } } }],
    });
    expect(shoppingSuggestions(corrected, 'PEN')).toEqual([{ name: 'Pencil', currency: 'MXN' }]);

    const voided = voidMovement(corrected, movementId);

    expect(shoppingListsView(voided, today)[0]).toMatchObject({
      pendingItems: [{ id: firstId }, { id: secondId }],
      estimateMinor: '2600',
      budget: { availableMinor: '5000' },
      purchases: [],
    });
    expect(shoppingSuggestions(voided)).toEqual([]);

    const boughtAgain = await apply(voided, { ...purchase, movementId: requestId });

    expect(boughtAgain.movements).toHaveLength(2);
    expect(shoppingListsView(boughtAgain, today)[0].pendingItems).toEqual([
      {
        id: secondId,
        name: 'Pencil',
        estimateMinor: '500',
        effectiveCategory: 'uncategorized',
        categoryExplicit: false,
      },
    ]);
  });

  it('validates selected items, positive totals and active accounts', async () => {
    const ledger = await withList();
    const archived = archiveAccount(ledger, accountId);

    await expect(apply(archiveAccount(budgetedLedger(), accountId), create)).rejects.toThrow('account_archived');

    await expect(apply(archived, purchase)).rejects.toThrow('account_archived');

    await expect(apply(ledger, { ...purchase, itemIds: [] })).rejects.toThrow();

    await expect(apply(ledger, { ...purchase, itemIds: [firstId, firstId] })).rejects.toThrow();

    await expect(apply(ledger, { ...purchase, itemIds: [requestId] })).rejects.toThrow('shopping_item_missing');

    await expect(apply(ledger, { ...purchase, amountMinor: '0' })).rejects.toThrow();
  });

  it('allows pending substitutions and archiving and preserves confirmed history', async () => {
    const before = await withList();
    const ledger = await apply(before, purchase);
    const update = (change: Extract<FinanceOperation, { kind: 'update_shopping_list' }>['change'], current = ledger) =>
      apply(current, { kind: 'update_shopping_list', listId, change });
    const remove = { action: 'remove_item', itemId: secondId } as const;
    const substitute = { action: 'edit_item', itemId: secondId, item: { name: 'Pen' } } as const;

    await expect(update({ ...remove, itemId: firstId })).rejects.toThrow('shopping_item_purchased');

    await expect(update({ ...substitute, itemId: firstId })).rejects.toThrow('shopping_item_purchased');

    const edited = await update(substitute);

    expect(shoppingListsView(edited, today)[0].pendingItems).toEqual([
      { id: secondId, name: 'Pen', effectiveCategory: 'uncategorized', categoryExplicit: false },
    ]);

    const removed = await update(remove, edited);
    const renamed = await update({ action: 'rename', name: 'Updated list' }, removed);
    const archived = await update({ action: 'archive' }, renamed);

    expect(shoppingListsView(archived, today)[0]).toMatchObject({
      archived: true,
      name: 'Updated list',
      pendingItems: [],
      purchases: [{ items: [{ id: firstId }] }],
    });

    await expect(update(remove, archived)).rejects.toThrow('shopping_list_archived');
  });

  it('returns the original receipt on a request retry before checking whether items are still pending', async () => {
    const plan = { requestId, operations: [purchase] };
    const digest = await changePlanDigest(plan);
    const before = await withList();
    const result = await applyChangePlan(before, plan, digest, newId);
    const retry = await applyChangePlan(result.ledger, plan, digest, newId);

    expect(result.results).toEqual([{ movementId }]);
    expect(retry.ledger).toBe(result.ledger);
    expect(result.ledger.movements).toHaveLength(1);

    const changed = { requestId, operations: [{ ...purchase, amountMinor: '2500' }] };
    const changedDigest = await changePlanDigest(changed);

    await expect(applyChangePlan(result.ledger, changed, changedDigest, newId)).rejects.toThrow('request_conflict');
  });

  it('allows the hundredth list and counts archived lists toward the vault limit', async () => {
    const archived = Array.from({ length: 99 }, () => ({
      ...create.list,
      id: crypto.randomUUID(),
      archived: true,
      items: [],
    }));
    const ledger = await apply({ ...budgetedLedger(), shoppingLists: archived }, create);
    const lists = ledger.shoppingLists!;
    const extra = { ...lists[99], id: requestId };

    expect(lists).toHaveLength(100);
    expect(ledgerSchema.safeParse(ledger).success).toBe(true);
    expect(ledgerSchema.safeParse({ ...ledger, shoppingLists: [...lists, extra] }).success).toBe(false);

    await expect(apply(ledger, { ...create, listId: extra.id })).rejects.toThrow('shopping_list_limit');

    expect(ledger.shoppingLists).toHaveLength(100);
  });

  it('allows the two hundredth item and rejects adding another item', async () => {
    const items = Array.from({ length: 199 }, () => ({ id: crypto.randomUUID(), name: 'Synthetic item' }));
    const list = { ...create.list, id: listId, archived: false, items };
    const add: FinanceOperation = {
      kind: 'update_shopping_list',
      listId,
      change: { action: 'add_item', itemId: firstId, item: { name: 'Notebook' } },
    };
    const ledger = await apply({ ...budgetedLedger(), shoppingLists: [list] }, add);
    const full = ledger.shoppingLists![0];
    const extra = { id: secondId, name: 'Pencil' };

    expect(full.items).toHaveLength(200);
    expect(ledgerSchema.safeParse(ledger).success).toBe(true);
    expect(
      ledgerSchema.safeParse({ ...ledger, shoppingLists: [{ ...full, items: [...full.items, extra] }] }).success,
    ).toBe(false);

    await expect(
      apply(ledger, { ...add, change: { action: 'add_item', itemId: extra.id, item: { name: extra.name } } }),
    ).rejects.toThrow('shopping_item_limit');

    expect(ledger.shoppingLists![0].items).toHaveLength(200);
  });

  it('classifies single purchases and new transactions as daily regardless of date', () => {
    const ledger = budgetedLedger();

    expect(classifyFinanceChange(ledger, [create], today)).toBe('daily');
    expect(classifyFinanceChange(ledger, [create, purchase], today)).toBe('sensitive');

    for (const date of ['2024-01-01', '2026-11-01', today, '2027-01-01']) {
      const add: FinanceOperation = {
        kind: 'add_transaction',
        movement: { kind: 'expense', accountId, date, amountMinor: '2400', note: '' },
      };

      expect(classifyFinanceChange(ledger, [add], today)).toBe('daily');
      expect(classifyFinanceChange(ledger, [{ ...purchase, date }], today)).toBe('daily');
    }
  });
});

it('keeps old item bytes with and without an automatic choice', async () => {
  const ledger = await withList();
  const automatic = await apply(ledger, {
    kind: 'update_shopping_list',
    listId,
    change: { action: 'edit_item', itemId: firstId, item: { category: 'automatic' } },
  });
  const oldList = `"shoppingLists":[{"id":"${listId}","name":"Synthetic shop","accountId":"${accountId}","category":"Books","archived":false,"items":[{"id":"${firstId}","name":"Notebook","estimateMinor":"2100"},{"id":"${secondId}","name":"Pencil","estimateMinor":"500"}]}]`;
  const before = personalLedgerIndexText(splitPersonalLedger(ledger, newId).index);

  expect(before).toContain(oldList);
  expect(personalLedgerIndexText(splitPersonalLedger(automatic, newId).index)).toBe(before);
  expect(automatic.shoppingLists?.[0].items[0]).not.toHaveProperty('category');
});

it('keeps an unfamiliar choice through an edit and purchase, until automatic is chosen', async () => {
  const ledger = await withList();
  const edit = (before: Ledger, item: { name?: string; estimateMinor?: string; category?: string }) =>
    apply(before, { kind: 'update_shopping_list', listId, change: { action: 'edit_item', itemId: firstId, item } });
  const categorized = await edit(ledger, { category: 'future-goods' });
  const renamed = await edit(categorized, { name: 'Rice', estimateMinor: '2100' });
  const [list] = shoppingListsView(renamed, today);

  expect(list.pendingItems[0]).toMatchObject({
    category: 'future-goods',
    effectiveCategory: 'uncategorized',
    categoryExplicit: true,
    estimateMinor: '2100',
  });

  const bought = await apply(renamed, purchase);

  expect(shoppingListsView(bought, today)[0].purchases[0].items[0]).toEqual(list.pendingItems[0]);

  const automatic = await edit(renamed, { category: 'automatic' });

  expect(automatic.shoppingLists?.[0].items[0]).not.toHaveProperty('category');
  expect(shoppingListsView(automatic, today)[0].pendingItems[0]).toMatchObject({
    effectiveCategory: 'pantry',
    categoryExplicit: false,
    estimateMinor: '2100',
  });
});
