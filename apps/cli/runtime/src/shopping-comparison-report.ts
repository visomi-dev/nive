import {
  currency,
  expenseItemName,
  groupShoppingItems,
  normalizedItemName,
  notItemizedMinor,
  shoppingCategories,
  type ShoppingChange,
  type ShoppingComparison,
  type ShoppingExpense,
  type ShoppingItemOverride,
  type ShoppingOverrides,
} from '@nive/finance';
import { z } from 'zod';

import { reportMinor } from './spending-report';

const missingLimit = 10;
const ruleLimit = 20;

export const shoppingComparisonRules = z
  .array(
    z
      .strictObject({
        name: expenseItemName,
        cadence: z.enum(['fortnightly', 'monthly', 'occasional']).optional(),
        oneOff: z.literal(true).optional(),
      })
      .refine(({ cadence, oneOff }) => cadence !== undefined || oneOff === true),
  )
  .max(ruleLimit)
  .refine((rules) => {
    const keys = rules.map(({ name }) => normalizedItemName(name));

    return keys.every(Boolean) && new Set(keys).size === keys.length;
  });

export const personalShoppingComparisonSelection = z.strictObject({
  movementId: z.uuid(),
  rules: shoppingComparisonRules.optional(),
});
export const householdShoppingComparisonSelection = z.strictObject({
  expenseId: z.uuid(),
  rules: shoppingComparisonRules.optional(),
});

const shoppingCategory = z.enum(shoppingCategories);
const change = z.strictObject({
  name: expenseItemName,
  category: shoppingCategory,
  differenceMinor: reportMinor,
  reason: z.enum(['quantity', 'price-up', 'price-down', 'first', 'missing']),
});
const shoppingComparisonReportSchema = z.strictObject({
  date: z.iso.date(),
  currency,
  status: z.enum([
    'compared',
    'no-items',
    'not-purchase',
    'voided',
    'insufficient-history',
    'limited-history',
    'nothing-due',
  ]),
  totalMinor: reportMinor,
  usualMinor: reportMinor.nullable(),
  differenceMinor: reportMinor.nullable(),
  comparedMinor: reportMinor.nullable(),
  outsideComparisonMinor: reportMinor.nullable(),
  unitemizedMinor: reportMinor.nullable(),
  mostChanged: z.array(change).max(3),
  missing: z.array(change).max(missingLimit),
  moreMissing: z.int().nonnegative(),
  categories: z
    .array(
      z.strictObject({
        category: shoppingCategory,
        amountMinor: reportMinor,
        usualMinor: reportMinor.nullable(),
        comparedMinor: reportMinor.nullable(),
        differenceMinor: reportMinor.nullable(),
      }),
    )
    .max(shoppingCategories.length),
  oneOffs: z
    .array(
      z.strictObject({ name: expenseItemName, amountMinor: reportMinor, reason: z.enum(['one-off', 'occasional']) }),
    )
    .max(ruleLimit),
});

export const shoppingComparisonData = z.strictObject({ shoppingComparison: shoppingComparisonReportSchema });
export type ShoppingComparisonReport = z.infer<typeof shoppingComparisonReportSchema>;
export type ShoppingComparisonRules = z.infer<typeof shoppingComparisonRules>;

function comparisonOverrides(rules: ShoppingComparisonRules, expenseId: string): ShoppingOverrides {
  return new Map(
    rules.map(({ name, cadence, oneOff }) => {
      const rule: ShoppingItemOverride = {
        ...(cadence && { cadence }),
        ...(oneOff && { oneOffExpenseIds: new Set([expenseId]) }),
      };

      return [normalizedItemName(name), rule];
    }),
  );
}

function ruleExclusions(items: NonNullable<ShoppingExpense['items']>, overrides: ShoppingOverrides, id: string) {
  const excluded = new Map<string, { name: string; amount: bigint; reason: 'one-off' | 'occasional' }>();

  for (const item of items) {
    const key = normalizedItemName(item.name);
    const rule = overrides.get(key);
    const oneOff = rule?.oneOffExpenseIds?.has(id);

    if (oneOff || rule?.cadence === 'occasional') {
      const entry = excluded.get(key) ?? { name: item.name, amount: 0n, reason: oneOff ? 'one-off' : 'occasional' };

      entry.amount += BigInt(item.amountMinor);
      excluded.set(key, entry);
    }
  }

  return [...excluded.values()].map(({ name, amount, reason }) => ({ name, amountMinor: amount.toString(), reason }));
}

function comparisonStatus(expense: ShoppingExpense, result?: ShoppingComparison): ShoppingComparisonReport['status'] {
  if (!result) {
    return 'not-purchase';
  }

  if (expense.voided) {
    return 'voided';
  }

  return expense.items?.length ? result.status : 'no-items';
}

function categoryBreakdown(
  items: NonNullable<ShoppingExpense['items']>,
  comparison?: Extract<ShoppingComparison, { status: 'compared' }>,
): ShoppingComparisonReport['categories'] {
  const receiptCategories = new Map(
    groupShoppingItems(items, (item) => BigInt(item.amountMinor)).map(({ category, subtotal }) => [category, subtotal]),
  );

  return shoppingCategories.flatMap((category) => {
    const amounts = comparison?.categoryComparison.get(category);

    if (!amounts && !receiptCategories.has(category)) {
      return [];
    }

    const { usual, compared } = amounts ?? { usual: 0n, compared: 0n };

    return [
      {
        category,
        amountMinor: (receiptCategories.get(category) ?? 0n).toString(),
        usualMinor: comparison ? usual.toString() : null,
        comparedMinor: comparison ? compared.toString() : null,
        differenceMinor: comparison ? (compared - usual).toString() : null,
      },
    ];
  });
}

function describeChange({ name, category, differenceMinor, reason }: ShoppingChange) {
  return { name, category, differenceMinor, reason };
}

function comparisonTotals(comparison?: Extract<ShoppingComparison, { status: 'compared' }>) {
  const { usualMinor, differenceMinor, comparedMinor, outsideComparisonMinor } = comparison ?? {};

  return {
    usualMinor: usualMinor ?? null,
    differenceMinor: differenceMinor ?? null,
    comparedMinor: comparedMinor ?? null,
    outsideComparisonMinor: outsideComparisonMinor ?? null,
  };
}

export function shoppingComparisonReport(
  expense: ShoppingExpense,
  rules: ShoppingComparisonRules = [],
  compare?: (overrides: ShoppingOverrides) => ShoppingComparison | undefined,
): ShoppingComparisonReport {
  const overrides = comparisonOverrides(rules, expense.id);
  const result = compare?.(overrides);
  const status = comparisonStatus(expense, result);
  const purchase = status !== 'not-purchase' && status !== 'voided';
  const items = purchase ? (expense.items ?? []) : [];
  const comparison = result?.status === 'compared' ? result : undefined;
  const missing = comparison?.changes.filter(({ reason }) => reason === 'missing') ?? [];

  return {
    date: expense.date,
    currency: expense.currency,
    status,
    totalMinor: expense.amountMinor,
    ...comparisonTotals(comparison),
    unitemizedMinor: purchase ? notItemizedMinor(expense).toString() : null,
    mostChanged: comparison?.mostChanged.map(describeChange) ?? [],
    missing: missing.slice(0, missingLimit).map(describeChange),
    moreMissing: Math.max(0, missing.length - missingLimit),
    categories: categoryBreakdown(items, comparison),
    oneOffs: ruleExclusions(items, overrides, expense.id),
  };
}
