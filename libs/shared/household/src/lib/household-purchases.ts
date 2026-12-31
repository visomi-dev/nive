import {
  applyShoppingCategory,
  budgetPeriodContaining,
  shoppingCategoryChoice,
  storedShoppingCategory,
  expenseItemMoney as estimateSchema,
  expenseItemQuantity as quantitySchema,
  quantityThousandths,
  positiveMinor,
} from '@nive/finance';
import { z } from 'zod';

import type { HouseholdLedger } from './household-ledger';

export { expenseItems as householdExpenseItems } from '@nive/finance';

export const maxHouseholdPurchases = 100;
export const maxPurchaseItems = 100;
export const maxHouseholdPlanItems = 600;
export const maxPurchaseItemNameLength = 48;

function shoppingText(max: number) {
  // Exclude control characters and lone surrogates, which can expand to six bytes in JSON.
  return z
    .string()
    .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value))
    .trim()
    .min(1)
    .max(max);
}

export const maxHouseholdLabelLength = 48;
export const householdGroupSchema = shoppingText(maxHouseholdLabelLength);
export const householdAccountSchema = householdGroupSchema;
const purchaseItemInput = z.strictObject({
  id: z.uuid(),
  name: shoppingText(maxPurchaseItemNameLength),
  quantity: quantitySchema,
  unitPriceMinor: estimateSchema.optional(),
  unit: shoppingText(12).optional(),
  category: storedShoppingCategory.optional(),
});
const purchaseItem = purchaseItemInput.extend({ done: z.boolean() });
const purchaseFields = z.strictObject({
  id: z.uuid(),
  name: shoppingText(80),
  date: z.iso.date(),
  group: householdGroupSchema.optional(),
  manualEstimateMinor: estimateSchema.optional(),
});

export const plannedPurchaseSchema = purchaseFields.extend({
  archived: z.boolean(),
  expenseId: z.uuid().optional(),
  items: z.array(purchaseItem).max(maxPurchaseItems).refine(uniqueIds),
});
export const plannedPurchasesSchema = z
  .array(plannedPurchaseSchema)
  .max(maxHouseholdPurchases)
  .refine(uniqueIds)
  .refine((purchases) => purchases.reduce((sum, purchase) => sum + purchase.items.length, 0) <= maxHouseholdPlanItems);

function uniqueIds(rows: readonly { id: string }[]) {
  return new Set(rows.map(({ id }) => id)).size === rows.length;
}

const purchaseItemChange = purchaseItemInput.extend({ category: shoppingCategoryChoice.optional() });

export const purchaseItemInputSchema = purchaseItemChange.extend({ quantity: quantitySchema.default('1') });

export const createPurchaseInput = purchaseFields.extend({
  items: z.array(purchaseItemInputSchema).max(maxPurchaseItems).default([]),
});
export const editPurchaseInput = purchaseFields
  .extend({
    group: householdGroupSchema.nullable(),
    manualEstimateMinor: estimateSchema.nullable(),
  })
  .omit({ id: true })
  .partial();
export const repeatPurchaseInput = z.strictObject({ id: z.uuid(), newId: z.uuid(), date: z.iso.date() });
export const recordPurchaseInput = z.strictObject({
  id: z.uuid(),
  expenseId: z.uuid(),
  amountMinor: positiveMinor,
  payerId: z.uuid(),
  date: z.iso.date(),
  account: householdAccountSchema.optional(),
  accountId: z.uuid().optional(),
});

export type PlannedPurchase = z.infer<typeof plannedPurchaseSchema>;
export type PurchaseItem = z.infer<typeof purchaseItem>;
export type HouseholdTick = { kind: 'tick-purchase-item'; id: string; itemId: string; done: boolean };
export type HouseholdPurchaseChange =
  | { kind: 'create-purchase'; value: z.input<typeof createPurchaseInput> }
  | { kind: 'edit-purchase'; id: string; changes: z.infer<typeof editPurchaseInput> }
  | { kind: 'archive-purchase'; id: string; archived: boolean }
  | { kind: 'add-purchase-item'; id: string; item: z.infer<typeof purchaseItemChange> }
  | { kind: 'edit-purchase-item'; id: string; item: z.infer<typeof purchaseItemChange> }
  | { kind: 'remove-purchase-item'; id: string; itemId: string }
  | HouseholdTick
  | { kind: 'delete-purchase'; id: string }
  | ({ kind: 'repeat-purchase' } & z.infer<typeof repeatPurchaseInput>)
  | ({ kind: 'record-purchase' } & z.infer<typeof recordPurchaseInput>);

export function purchaseItemEstimate({ quantity, unitPriceMinor }: Pick<PurchaseItem, 'quantity' | 'unitPriceMinor'>) {
  if (unitPriceMinor === undefined) {
    return undefined;
  }

  const thousandths = quantityThousandths(quantity);

  // Round each line to the nearest minor unit, with half a unit rounding up.
  return (thousandths * BigInt(unitPriceMinor) + 500n) / 1000n;
}

export function purchaseEstimate(purchase: PlannedPurchase) {
  const prices = purchase.items.map(purchaseItemEstimate).filter((price) => price !== undefined);

  if (prices.length) {
    return prices.reduce((sum, price) => sum + price, 0n);
  }

  return purchase.manualEstimateMinor === undefined ? undefined : BigInt(purchase.manualEstimateMinor);
}

export function householdGroups(ledger: HouseholdLedger) {
  const groups = [...ledger.expenses.filter(({ voided }) => !voided), ...(ledger.plannedPurchases ?? [])].flatMap(
    ({ group }) => (group === undefined ? [] : [group]),
  );

  return [...new Set(groups)].sort((left, right) => left.localeCompare(right));
}

export function householdPurchasePlan(ledger: HouseholdLedger, day: string) {
  const period = budgetPeriodContaining('biweekly', day);
  const expenses = new Map(ledger.expenses.filter(({ voided }) => !voided).map((entry) => [entry.id, entry]));
  const purchases = (ledger.plannedPurchases ?? [])
    .filter(({ date }) => date >= period.start && date <= period.end)
    .sort((left, right) => left.date.localeCompare(right.date) || left.id.localeCompare(right.id));
  const groups = new Map<string | undefined, { estimate: bigint; left: bigint }>();
  let estimate = 0n;
  let left = 0n;

  const rows = purchases.map((purchase) => {
    const estimated = purchaseEstimate(purchase);
    const actual = purchase.expenseId ? expenses.get(purchase.expenseId) : undefined;

    if (!purchase.archived || actual) {
      const subtotal = groups.get(purchase.group) ?? { estimate: 0n, left: 0n };
      const amount = estimated ?? 0n;

      estimate += amount;
      subtotal.estimate += amount;

      if (actual) {
        left -= BigInt(actual.amountMinor);
        subtotal.left -= BigInt(actual.amountMinor);
      }

      left += amount;
      subtotal.left += amount;
      groups.set(purchase.group, subtotal);
    }

    return {
      ...purchase,
      estimateMinor: estimated?.toString(),
      actualMinor: actual?.amountMinor,
      differenceMinor:
        estimated !== undefined && actual ? (BigInt(actual.amountMinor) - estimated).toString() : undefined,
    };
  });

  return {
    period: { ...period, kind: 'biweekly' as const },
    purchases: rows,
    estimateMinor: estimate.toString(),
    leftMinor: left.toString(),
    groups: Array.from(groups, ([group, totals]) => ({
      group,
      estimateMinor: totals.estimate.toString(),
      leftMinor: totals.left.toString(),
    })),
  };
}

export function changeHouseholdPurchase(
  ledger: HouseholdLedger,
  change: Exclude<HouseholdPurchaseChange, { kind: 'record-purchase' }>,
): HouseholdLedger {
  const purchases = ledger.plannedPurchases ?? [];

  if (change.kind === 'create-purchase') {
    const { items, ...fields } = createPurchaseInput.parse(change.value);

    return {
      ...ledger,
      plannedPurchases: [
        ...purchases,
        { ...fields, archived: false, items: items.map((item) => ({ ...applyShoppingCategory(item), done: false })) },
      ],
    };
  }

  const purchase = purchases.find(({ id }) => id === change.id);

  if (!purchase) {
    throw new Error('household_purchase_unavailable');
  }

  if (change.kind === 'repeat-purchase') {
    const { date, newId } = change;

    if (budgetPeriodContaining('biweekly', date).start === budgetPeriodContaining('biweekly', purchase.date).start) {
      throw new Error('household_purchase_repeat_period');
    }

    const actual = ledger.expenses.find(({ id, voided }) => id === purchase.expenseId && !voided);
    const manualEstimateMinor = purchase.items.every(({ unitPriceMinor }) => unitPriceMinor === undefined)
      ? (actual?.amountMinor ?? purchase.manualEstimateMinor)
      : purchase.manualEstimateMinor;

    return {
      ...ledger,
      plannedPurchases: [
        ...purchases,
        {
          ...purchase,
          id: newId,
          date,
          archived: false,
          expenseId: undefined,
          manualEstimateMinor,
          items: purchase.items.map((item) => ({ ...item, done: false })),
        },
      ],
    };
  }

  if (change.kind === 'delete-purchase') {
    return { ...ledger, plannedPurchases: purchases.filter((row) => row !== purchase) };
  }

  const updated = updatePurchase(purchase, change);

  return { ...ledger, plannedPurchases: purchases.map((row) => (row === purchase ? updated : row)) };
}

function updatePurchase(
  purchase: PlannedPurchase,
  change: Exclude<
    HouseholdPurchaseChange,
    { kind: 'create-purchase' | 'repeat-purchase' | 'record-purchase' | 'delete-purchase' }
  >,
): PlannedPurchase {
  if (change.kind === 'archive-purchase') {
    return { ...purchase, archived: change.archived };
  }

  if (purchase.archived || purchase.expenseId) {
    throw new Error('household_purchase_unavailable');
  }

  switch (change.kind) {
    case 'edit-purchase': {
      const { group, manualEstimateMinor, ...fields } = change.changes;

      return {
        ...purchase,
        ...fields,
        ...(group !== undefined && { group: group ?? undefined }),
        ...(manualEstimateMinor !== undefined && { manualEstimateMinor: manualEstimateMinor ?? undefined }),
      };
    }
    case 'add-purchase-item':
      return { ...purchase, items: [...purchase.items, { ...applyShoppingCategory(change.item), done: false }] };
    case 'edit-purchase-item':
    case 'remove-purchase-item':
    case 'tick-purchase-item': {
      const itemId = change.kind === 'edit-purchase-item' ? change.item.id : change.itemId;

      if (purchase.items.every(({ id }) => id !== itemId)) {
        throw new Error('household_purchase_item_unavailable');
      }

      const transform = (item: PurchaseItem) => {
        if (item.id !== itemId) {
          return [item];
        }

        switch (change.kind) {
          case 'edit-purchase-item':
            return [{ ...applyShoppingCategory(change.item, item.category), done: item.done }];
          case 'remove-purchase-item':
            return [];
          case 'tick-purchase-item':
            return [{ ...item, done: change.done }];
        }
      };

      return { ...purchase, items: purchase.items.flatMap(transform) };
    }
  }
}

export function householdUsesPurchaseFields(ledger: HouseholdLedger) {
  return (
    ledger.plannedPurchases !== undefined ||
    ledger.expenses.some(({ group, items }) => group !== undefined || items !== undefined)
  );
}
