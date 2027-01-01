import { z } from 'zod';

import { budgetChainKey, budgetPeriodContaining, budgetPeriodKind } from './budget-period';
import { budgetsForPeriod } from './budgets';
import { exactItemUnitPrice, normalizedItemName } from './expense-items';
import { movementKind } from './household-movements';
import {
  budgetPeriodLine,
  currency as currencySchema,
  ledgerAccount,
  ledgerLabel,
  maxShoppingItems,
  maxShoppingLists,
  movementNote,
  movementRecord,
  positiveMinor,
  postMovement,
  requireActiveAccount,
  shoppingItem,
  shoppingList,
  type Ledger,
} from './ledger';
import {
  applyShoppingCategory,
  describeShoppingCategory,
  shoppingCategoryChoice,
  shoppingCategoryReadFields,
} from './shopping-categories';

const itemDraft = shoppingItem
  .omit({ id: true, purchaseMovementId: true })
  .extend({ category: shoppingCategoryChoice.optional() });
const itemEdit = itemDraft.partial().refine((item) => Object.values(item).some((value) => value !== undefined));
const listDraft = shoppingList.pick({ name: true, accountId: true, category: true });
const listIdSchema = z.uuid();

export const shoppingOperations = {
  create_shopping_list: z.strictObject({
    kind: z.literal('create_shopping_list'),
    listId: listIdSchema.optional(),
    list: listDraft,
  }),
  update_shopping_list: z.strictObject({
    kind: z.literal('update_shopping_list'),
    listId: listIdSchema,
    change: z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('rename'), name: ledgerLabel }),
      z.strictObject({ action: z.literal('add_item'), itemId: z.uuid().optional(), item: itemDraft }),
      z.strictObject({ action: z.literal('edit_item'), itemId: z.uuid(), item: itemEdit }),
      z.strictObject({ action: z.literal('remove_item'), itemId: z.uuid() }),
      z.strictObject({ action: z.literal('archive') }),
    ]),
  }),
  record_purchase: z.strictObject({
    kind: z.literal('record_purchase'),
    listId: listIdSchema,
    itemIds: z
      .array(z.uuid())
      .min(1)
      .refine((ids) => new Set(ids).size === ids.length),
    amountMinor: positiveMinor,
    date: z.iso.date(),
    note: movementNote.optional(),
    movementId: z.uuid().optional(),
  }),
};

const visibleItem = shoppingItem.omit({ purchaseMovementId: true }).extend(shoppingCategoryReadFields);

export function shoppingItemEstimate({ estimateMinor }: { estimateMinor?: string }): bigint | undefined {
  return estimateMinor === undefined ? undefined : BigInt(estimateMinor);
}

export const shoppingListViewSchema = shoppingList.omit({ items: true }).extend({
  accountName: ledgerLabel,
  accountArchived: z.boolean(),
  currency: currencySchema,
  pendingItems: z.array(visibleItem),
  estimateMinor: z.string().regex(/^(0|[1-9][0-9]*)$/),
  estimateDifferenceMinor: z
    .string()
    .regex(/^(0|-?[1-9][0-9]*)$/)
    .nullable(),
  budget: budgetPeriodLine.pick({ period: true, availableMinor: true }).optional(),
  purchases: z.array(
    z.strictObject({
      movement: movementRecord.omit({ sources: true, merchantIssuer: true }),
      items: z.array(visibleItem),
    }),
  ),
});

export const shoppingPrefix = z.string().trim().max(80);
export const maxShoppingSuggestions = 200;
export const shoppingSuggestionSchema = z.strictObject({
  name: ledgerLabel,
  currency: currencySchema,
  estimateMinor: positiveMinor.optional(),
});

export type ShoppingListView = z.infer<typeof shoppingListViewSchema>;
export type ShoppingItem = z.infer<typeof visibleItem>;
type ShoppingList = z.infer<typeof shoppingList>;
type Purchase = ShoppingListView['purchases'][number];
type ShoppingOperation = z.infer<(typeof shoppingOperations)[keyof typeof shoppingOperations]>;

function createShoppingList(ledger: Ledger, id: string, input: z.infer<typeof listDraft>): Ledger {
  requireActiveAccount(ledgerAccount(ledger, input.accountId));

  const lists = ledger.shoppingLists ?? [];

  if (lists.some((list) => list.id === id)) {
    throw new Error('shopping_list_duplicate');
  }

  if (lists.length >= maxShoppingLists) {
    throw new Error('shopping_list_limit');
  }

  const list = shoppingList.parse({ ...input, id, archived: false, items: [] });

  return { ...ledger, shoppingLists: [...lists, list] };
}

function activeList(ledger: Ledger, id: string): ShoppingList {
  const list = ledger.shoppingLists?.find((entry) => entry.id === id);

  if (!list) {
    throw new Error('shopping_list_missing');
  }

  if (list.archived) {
    throw new Error('shopping_list_archived');
  }

  return list;
}

function replaceList(ledger: Ledger, list: ShoppingList): Ledger {
  return { ...ledger, shoppingLists: ledger.shoppingLists?.map((entry) => (entry.id === list.id ? list : entry)) };
}

function confirmedMovements(ledger: Ledger) {
  return new Map(
    ledger.movements
      .filter((entry) => !entry.voided && movementKind(entry) === 'expense')
      .map(({ sources: _sources, merchantIssuer: _issuer, ...record }) => [record.id, record]),
  );
}

function requirePending(list: ShoppingList, id: string, confirmed: ReturnType<typeof confirmedMovements>): void {
  const item = list.items.find((entry) => entry.id === id);

  if (!item) {
    throw new Error('shopping_item_missing');
  }

  if (item.purchaseMovementId && confirmed.has(item.purchaseMovementId)) {
    throw new Error('shopping_item_purchased');
  }
}

function updateShoppingList(
  ledger: Ledger,
  operation: z.infer<typeof shoppingOperations.update_shopping_list>,
  newId: () => string,
): Ledger {
  const { listId, change } = shoppingOperations.update_shopping_list.parse(operation);
  const list = activeList(ledger, listId);

  switch (change.action) {
    case 'archive':
      return replaceList(ledger, { ...list, archived: true });
    case 'rename':
      return replaceList(ledger, { ...list, name: change.name });
    case 'add_item': {
      const id = change.itemId ?? newId();

      if (list.items.some((item) => item.id === id)) {
        throw new Error('shopping_item_duplicate');
      }

      if (list.items.length >= maxShoppingItems) {
        throw new Error('shopping_item_limit');
      }

      return replaceList(ledger, {
        ...list,
        items: [...list.items, shoppingItem.parse({ ...applyShoppingCategory(change.item), id })],
      });
    }
    case 'edit_item':
      requirePending(list, change.itemId, confirmedMovements(ledger));

      return replaceList(ledger, {
        ...list,
        items: list.items.map((item) => {
          if (item.id !== change.itemId) {
            return item;
          }

          const { name, estimateMinor, category } = change.item;

          return applyShoppingCategory(
            {
              name: name ?? item.name,
              estimateMinor: name === undefined && estimateMinor === undefined ? item.estimateMinor : estimateMinor,
              id: item.id,
              category,
            },
            item.category,
          );
        }),
      });
    case 'remove_item':
      requirePending(list, change.itemId, confirmedMovements(ledger));

      return replaceList(ledger, { ...list, items: list.items.filter((item) => item.id !== change.itemId) });
  }
}

function recordPurchase(
  ledger: Ledger,
  operation: z.infer<typeof shoppingOperations.record_purchase>,
  newId: () => string,
) {
  const input = shoppingOperations.record_purchase.parse(operation);
  const list = activeList(ledger, input.listId);
  const movementId = input.movementId ?? newId();
  const confirmed = confirmedMovements(ledger);

  requireActiveAccount(ledgerAccount(ledger, list.accountId));

  for (const id of input.itemIds) {
    requirePending(list, id, confirmed);
  }

  if (ledger.movements.some(({ id }) => id === movementId)) {
    throw new Error('movement_conflict');
  }

  const updated = postMovement(
    ledger,
    movementId,
    {
      kind: 'expense',
      accountId: list.accountId,
      amountMinor: input.amountMinor,
      date: input.date,
      note: input.note ?? '',
    },
    list.category,
  );
  const selected = new Set(input.itemIds);

  return {
    ledger: replaceList(updated, {
      ...list,
      items: list.items.map((item) => (selected.has(item.id) ? { ...item, purchaseMovementId: movementId } : item)),
    }),
    reference: { movementId },
  };
}

export function applyShoppingOperation(ledger: Ledger, operation: ShoppingOperation, newId: () => string) {
  switch (operation.kind) {
    case 'create_shopping_list': {
      const listId = operation.listId ?? newId();

      return { ledger: createShoppingList(ledger, listId, operation.list), reference: { listId } };
    }
    case 'update_shopping_list':
      return {
        ledger: updateShoppingList(ledger, operation, newId),
        reference: { listId: operation.listId },
      };
    case 'record_purchase':
      return recordPurchase(ledger, operation, newId);
  }
}

function listItems(list: ShoppingList, confirmed: ReturnType<typeof confirmedMovements>) {
  const pendingItems: ShoppingItem[] = [];
  const purchases = new Map<string, Purchase>();

  for (const { purchaseMovementId, ...item } of list.items) {
    const movement = purchaseMovementId && confirmed.get(purchaseMovementId);
    const visible = { ...item, ...describeShoppingCategory(item) };

    if (movement) {
      const purchase = purchases.get(movement.id) ?? { movement, items: [] };

      purchase.items.push(visible);
      purchases.set(movement.id, purchase);
    } else {
      pendingItems.push(visible);
    }
  }

  return { pendingItems, purchases: [...purchases.values()] };
}

export function shoppingListsView(ledger: Ledger, today: string): ShoppingListView[] {
  const lists = ledger.shoppingLists ?? [];

  if (!lists.length) {
    return [];
  }

  const confirmed = confirmedMovements(ledger);
  const budgets = new Map(
    budgetPeriodKind.options.flatMap((kind) =>
      budgetsForPeriod(ledger, budgetPeriodContaining(kind, today), today).map(
        (row) =>
          [
            budgetChainKey(row.accountId, row.category),
            { period: row.period, availableMinor: row.availableMinor },
          ] as const,
      ),
    ),
  );

  return lists.map(({ items, ...list }) => {
    const account = ledgerAccount(ledger, list.accountId);
    const { pendingItems, purchases } = listItems({ ...list, items }, confirmed);
    const estimate = pendingItems.reduce((sum, item) => sum + (shoppingItemEstimate(item) ?? 0n), 0n);
    const budget = budgets.get(budgetChainKey(list.accountId, list.category));
    const available = BigInt(budget?.availableMinor ?? '0');

    return {
      ...list,
      accountName: account.name,
      accountArchived: account.archived ?? false,
      currency: account.currency,
      pendingItems,
      estimateMinor: estimate.toString(),
      estimateDifferenceMinor: budget ? (estimate - available).toString() : null,
      budget,
      purchases,
    };
  });
}

export function shoppingSuggestions(ledger: Ledger, prefix = ''): z.infer<typeof shoppingSuggestionSchema>[] {
  const search = normalizedItemName(shoppingPrefix.parse(prefix));
  const confirmed = confirmedMovements(ledger);
  const suggestions = new Map<string, z.infer<typeof shoppingSuggestionSchema>>();
  const add = (name: string, currency: ShoppingListView['currency'], estimateMinor?: string) => {
    const normalized = normalizedItemName(name);
    const key = JSON.stringify([currency, normalized]);

    if (suggestions.size < maxShoppingSuggestions && normalized.startsWith(search) && !suggestions.has(key)) {
      suggestions.set(key, { name, currency, ...(estimateMinor && { estimateMinor }) });
    }
  };
  const latest = [...confirmed.values()].reverse().sort((a, b) => b.movement.date.localeCompare(a.movement.date));

  for (const { movement } of latest) {
    if (suggestions.size >= maxShoppingSuggestions) {
      break;
    }

    if (movement.kind !== 'expense') {
      continue;
    }

    const { currency } = ledgerAccount(ledger, movement.accountId);

    for (const item of [...(movement.items ?? [])].reverse()) {
      const price = item.unitPriceMinor ?? exactItemUnitPrice(item);

      add(item.name, currency, price === '0' ? undefined : price);
    }
  }

  for (const list of ledger.shoppingLists ?? []) {
    for (const { movement, items } of listItems(list, confirmed).purchases) {
      const { currency } = ledgerAccount(ledger, movement.movement.accountId);

      for (const { name } of items) {
        add(name, currency);
      }
    }
  }

  return [...suggestions.values()];
}
