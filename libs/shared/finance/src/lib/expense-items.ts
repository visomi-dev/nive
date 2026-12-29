import { z } from 'zod';

import { ledgerLabel, positiveMinor } from './accounts';

export const maxExpenseItems = 200;
export const maxExpenseItemNameLength = 60;
export const expenseItemName = z
  .string()
  .refine((value) => !/[\p{Cc}\p{Cs}]/u.test(value))
  .trim()
  .min(1)
  .max(maxExpenseItemNameLength);
export const expenseItemQuantity = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,3})?$/)
  .refine((value) => /[1-9]/.test(value));
export const expenseItemMoney = z.union([z.literal('0'), positiveMinor]);

export const expenseItem = z.strictObject({
  name: expenseItemName,
  quantity: expenseItemQuantity,
  unitPriceMinor: expenseItemMoney.optional(),
  amountMinor: expenseItemMoney,
});
export const expenseItems = z.array(expenseItem).max(maxExpenseItems);
export const categorizedExpenseItems = z
  .array(expenseItem.extend({ category: ledgerLabel.optional() }))
  .max(maxExpenseItems);

export type ExpenseItem = z.infer<typeof expenseItem>;
export type CategorizedExpenseItem = z.infer<typeof categorizedExpenseItems>[number];

type ExpenseAmounts = { amountMinor: string; items?: readonly ExpenseItem[] | undefined };

export function notItemizedMinor({ amountMinor, items = [] }: ExpenseAmounts): bigint {
  return BigInt(amountMinor) - items.reduce((sum, item) => sum + BigInt(item.amountMinor), 0n);
}

export const expenseItemsTotalError = 'expense_items_total';

export function expenseItemsFit({ amountMinor, items }: ExpenseAmounts): boolean {
  // Let shape validation report malformed strings.
  return (
    !items ||
    !positiveMinor.safeParse(amountMinor).success ||
    items.some((item) => !/^\d+$/.test(item.amountMinor)) ||
    notItemizedMinor({ amountMinor, items }) >= 0n
  );
}

export function requireExpenseItemsFit(expense: ExpenseAmounts): void {
  if (!expenseItemsFit(expense)) {
    throw new Error(expenseItemsTotalError);
  }
}

export function expenseCategoryAmounts(
  expense: { amountMinor: string; items?: readonly CategorizedExpenseItem[] | undefined },
  category: string | undefined,
): ReadonlyMap<string | undefined, bigint> {
  const amounts = new Map<string | undefined, bigint>();
  const remainder = notItemizedMinor(expense);

  if (remainder > 0n) {
    amounts.set(category, remainder);
  }

  for (const item of expense.items ?? []) {
    const key = item.category ?? category;
    const amount = BigInt(item.amountMinor);

    if (amount > 0n) {
      amounts.set(key, (amounts.get(key) ?? 0n) + amount);
    }
  }

  return amounts;
}

export function normalizedItemName(name: string): string {
  return name.trim().normalize('NFD').replaceAll(/\p{M}/gu, '').toLowerCase();
}

export function quantityThousandths(quantity: string): bigint {
  const [whole, decimals = ''] = quantity.split('.');

  return BigInt(whole + decimals.padEnd(3, '0'));
}

export function exactItemUnitPrice(item: Pick<ExpenseItem, 'quantity' | 'amountMinor'>): string | undefined {
  const units = quantityThousandths(item.quantity);
  const scaled = BigInt(item.amountMinor) * 1000n;

  return scaled % units === 0n ? expenseItemMoney.safeParse((scaled / units).toString()).data : undefined;
}

export function expenseItemHistory(
  expenses: Iterable<{ date: string; items?: readonly ExpenseItem[] | undefined; voided?: boolean | undefined }>,
  name: string,
  from: string,
  through: string,
) {
  const key = normalizedItemName(name);
  let purchases = 0;
  let latest: { date: string; amountMinor: string; unitPriceMinor?: string } | undefined;

  for (const { date, items, voided } of expenses) {
    if (voided || !items || date < from || date > through) {
      continue;
    }

    let bought = false;

    for (const item of items) {
      if (normalizedItemName(item.name) !== key) {
        continue;
      }

      bought = true;

      if (!latest || date >= latest.date) {
        const unitPriceMinor = item.unitPriceMinor ?? exactItemUnitPrice(item);

        latest = { date, amountMinor: item.amountMinor, ...(unitPriceMinor !== undefined && { unitPriceMinor }) };
      }
    }

    purchases += Number(bought);
  }

  return latest ? { ...latest, purchases } : null;
}

export const itemHistorySelection = z.strictObject({
  name: expenseItemName,
  months: z.int().min(1).max(12).optional(),
});

export function itemHistoryStart(today: string, months = 3): string {
  const start = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);

  start.setUTCMonth(start.getUTCMonth() - months + 1);

  return start.toISOString().slice(0, 10);
}

export const expenseItemHistoryResult = z.strictObject({
  date: z.iso.date(),
  amountMinor: expenseItemMoney,
  unitPriceMinor: expenseItemMoney.optional(),
  purchases: z.int().positive(),
});

export function expenseItemReview(expense: ExpenseAmounts): string[] {
  return expense.items === undefined
    ? []
    : [`Items: ${expense.items.length} · Not itemized: ${notItemizedMinor(expense)} minor units`];
}
