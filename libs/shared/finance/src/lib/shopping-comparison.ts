import type { Currency } from './accounts';
import { normalizedItemName, quantityThousandths, type CategorizedExpenseItem } from './expense-items';
import { movementKind } from './household-movements';
import type { Ledger } from './ledger';
import { shoppingItemCategory, type ShoppingCategory } from './shopping-categories';

export type ShoppingExpense = {
  id: string;
  currency: Currency;
  date: string;
  amountMinor: string;
  merchantId?: string | undefined;
  items?: readonly CategorizedExpenseItem[] | undefined;
  voided?: boolean | undefined;
};

export type ShoppingCadence = 'fortnightly' | 'monthly' | 'occasional';
export type ShoppingItemOverride = {
  readonly cadence?: ShoppingCadence;
  readonly oneOffExpenseIds?: ReadonlySet<string>;
};
/** Keys are normalized item names in the receipt's space and currency. */
export type ShoppingOverrides = ReadonlyMap<string, ShoppingItemOverride>;

type DayPurchase = { quantity: bigint; amount: bigint };
type NamedPurchase = DayPurchase & { item: CategorizedExpenseItem };
type PurchaseDays = Map<number, NamedPurchase>;
type ShoppingHistory = {
  dayCount: number;
  purchasesByName: Map<string, PurchaseDays>;
  sameDayNames: Set<string>;
  excludedNames: Set<string>;
};
type ChangeReason = 'quantity' | 'price-up' | 'price-down' | 'first' | 'missing';

export type ShoppingChange = {
  key: string;
  name: string;
  category: ShoppingCategory;
  reason: ChangeReason;
  quantity: string;
  usualQuantity?: string;
  differenceMinor: string;
  quantityEffectMinor: string;
  priceEffectMinor: string;
};

export type ShoppingCategoryComparison = {
  usual: bigint;
  compared: bigint;
};

export type ShoppingComparison =
  | { status: 'insufficient-history' | 'limited-history' | 'nothing-due' }
  | {
      status: 'compared';
      headline: boolean;
      usualMinor: string;
      comparedMinor: string;
      differenceMinor: string;
      outsideComparisonMinor: string;
      remainderMinor: string;
      mostChanged: ShoppingChange[];
      missing?: ShoppingChange;
      changes: ShoppingChange[];
      categoryComparison: ReadonlyMap<ShoppingCategory, ShoppingCategoryComparison>;
    };

export const shoppingComparisonLineLimit = 200_000;
const minimumPurchaseDays = 3;
const occasionalInterval = 14;
const cadenceDays = { fortnightly: 14, monthly: 30 } as const;
const defaultOverrides: ShoppingOverrides = new Map();

function calendarDay(date: string): number {
  return Date.parse(`${date}T00:00:00Z`) / 86_400_000;
}

function order(left: bigint, right: bigint): number {
  return left < right ? -1 : Number(left > right);
}

function roundedRatio(amount: bigint, quantity: bigint, units: bigint): bigint {
  return (amount * units + quantity / 2n) / quantity;
}

function showQuantity(thousandths: bigint): string {
  const decimals = (thousandths % 1000n).toString().padStart(3, '0').replace(/0+$/u, '');

  return thousandths / 1000n + (decimals ? `.${decimals}` : '');
}

function usualPurchase(purchases: PurchaseDays) {
  const days = [...purchases].sort(([left], [right]) => left - right);
  const gaps = days
    .slice(1)
    .map(([day], index) => day - days[index][0])
    .sort((left, right) => left - right);
  const quantities = days.map(([, purchase]) => purchase.quantity).sort(order);
  const prices = days.slice(-3).map(([, purchase]) => purchase);

  prices.sort((left, right) => order(left.amount * right.quantity, right.amount * left.quantity));

  const [lastDay, last] = days.at(-1)!;

  return {
    lastDay,
    last,
    rhythm: gaps[Math.floor(gaps.length / 2)],
    quantity: quantities[Math.floor(quantities.length / 2)],
    price: prices[1],
  };
}

function addLine(current: NamedPurchase | undefined, item: CategorizedExpenseItem): NamedPurchase {
  return {
    item: current?.item ?? item,
    quantity: (current?.quantity ?? 0n) + quantityThousandths(item.quantity),
    amount: (current?.amount ?? 0n) + BigInt(item.amountMinor),
  };
}

function isOneOff(rule: ShoppingItemOverride | undefined, expenseId: string): boolean {
  return rule?.oneOffExpenseIds?.has(expenseId) === true;
}

function excludedFromComparison(rule: ShoppingItemOverride | undefined, expenseId: string): boolean {
  return rule?.cadence === 'occasional' || isOneOff(rule, expenseId);
}

function currentPurchases(
  items: readonly CategorizedExpenseItem[],
  expenseId: string,
  overrides: ShoppingOverrides,
): Map<string, NamedPurchase> {
  const purchases = new Map<string, NamedPurchase>();

  for (const item of items) {
    const key = normalizedItemName(item.name);

    if (!excludedFromComparison(overrides.get(key), expenseId)) {
      purchases.set(key, addLine(purchases.get(key), item));
    }
  }

  return purchases;
}

function abs(amount: bigint): bigint {
  return amount < 0n ? -amount : amount;
}

function change(
  key: string,
  purchase: NamedPurchase,
  reason: ChangeReason,
  {
    difference,
    quantityEffect = 0n,
    priceEffect = 0n,
    usualQuantity,
  }: {
    difference: bigint;
    quantityEffect?: bigint;
    priceEffect?: bigint;
    usualQuantity?: bigint;
  },
): ShoppingChange {
  return {
    key,
    name: purchase.item.name,
    category: shoppingItemCategory(purchase.item),
    reason,
    quantity: showQuantity(reason === 'missing' ? 0n : purchase.quantity),
    ...(usualQuantity !== undefined && { usualQuantity: showQuantity(usualQuantity) }),
    differenceMinor: difference.toString(),
    quantityEffectMinor: quantityEffect.toString(),
    priceEffectMinor: priceEffect.toString(),
  };
}

function isEarlierShoppingExpense(expense: ShoppingExpense, earlier: ShoppingExpense) {
  return (
    earlier.id !== expense.id &&
    !earlier.voided &&
    earlier.currency === expense.currency &&
    earlier.merchantId === expense.merchantId &&
    earlier.date <= expense.date
  );
}

function readHistory(
  expense: ShoppingExpense,
  history: Iterable<ShoppingExpense>,
  overrides: ShoppingOverrides,
): ShoppingHistory | undefined {
  const historyDays = new Set<number>();
  const purchasesByName = new Map<string, PurchaseDays>();
  const sameDayNames = new Set<string>();
  const excludedNames = new Set<string>();
  const names = new Map<string, string>();
  let lines = 0;

  for (const earlier of history) {
    const { items } = earlier;

    if (!items?.length || !isEarlierShoppingExpense(expense, earlier)) {
      continue;
    }

    lines += items.length;

    if (lines > shoppingComparisonLineLimit) {
      return undefined;
    }

    const earlierDay = calendarDay(earlier.date);
    const sameDay = earlier.date === expense.date;

    if (!sameDay) {
      historyDays.add(earlierDay);
    }

    for (const item of items) {
      let key = names.get(item.name);

      if (key === undefined) {
        key = normalizedItemName(item.name);
        names.set(item.name, key);
      }

      if (isOneOff(overrides.get(key), earlier.id)) {
        excludedNames.add(key);
        continue;
      }

      if (sameDay) {
        sameDayNames.add(key);
        continue;
      }

      const purchases = purchasesByName.get(key) ?? new Map<number, NamedPurchase>();

      purchases.set(earlierDay, addLine(purchases.get(earlierDay), item));
      purchasesByName.set(key, purchases);
    }
  }

  return { dayCount: historyDays.size, purchasesByName, sameDayNames, excludedNames };
}

function boughtChange(
  key: string,
  bought: NamedPurchase,
  expected: bigint,
  { quantity, price, rhythm }: ReturnType<typeof usualPurchase>,
) {
  const restocking = rhythm >= occasionalInterval && bought.quantity >= 2n * quantity;
  const paid = restocking ? roundedRatio(bought.amount, bought.quantity, quantity) : bought.amount;
  const quantityEffect = restocking ? 0n : roundedRatio(price.amount, price.quantity, bought.quantity) - expected;
  const priceEffect = paid - expected - quantityEffect;

  if (quantityEffect === 0n && priceEffect === 0n) {
    return { paid };
  }

  const priceReason = priceEffect > 0n ? 'price-up' : 'price-down';
  const reason = abs(quantityEffect) >= abs(priceEffect) ? 'quantity' : priceReason;

  return {
    paid,
    difference: change(key, bought, reason, {
      difference: paid - expected,
      quantityEffect,
      priceEffect,
      usualQuantity: quantity,
    }),
  };
}

function categoryTotals(
  categories: Map<ShoppingCategory, ShoppingCategoryComparison>,
  item: CategorizedExpenseItem,
): ShoppingCategoryComparison {
  const category = shoppingItemCategory(item);
  const totals = categories.get(category) ?? { usual: 0n, compared: 0n };

  categories.set(category, totals);

  return totals;
}

function compareDueItems(
  expense: ShoppingExpense,
  current: Map<string, NamedPurchase>,
  { purchasesByName, sameDayNames }: ShoppingHistory,
  overrides: ShoppingOverrides,
) {
  const day = calendarDay(expense.date);
  const changes: ShoppingChange[] = [];
  const categoryComparison = new Map<ShoppingCategory, ShoppingCategoryComparison>();
  let usual = 0n;
  let compared = 0n;
  let hasUsualPurchase = false;

  for (const [key, purchases] of purchasesByName) {
    const bought = current.get(key);
    const rule = overrides.get(key);
    // Receipts have calendar dates only. Other purchases today could explain a missing line.

    if (
      excludedFromComparison(rule, expense.id) ||
      purchases.size < minimumPurchaseDays ||
      (bought ? sameDayNames.has(key) : sameDayNames.size > 0)
    ) {
      continue;
    }

    const typical = usualPurchase(purchases);

    if (rule?.cadence && rule.cadence !== 'occasional') {
      typical.rhythm = cadenceDays[rule.cadence];
    }

    const { quantity, price, rhythm, lastDay, last } = typical;

    if (BigInt(day - lastDay) * quantity < BigInt(rhythm) * last.quantity) {
      continue;
    }

    hasUsualPurchase = true;
    const expected = roundedRatio(price.amount, price.quantity, quantity);

    usual += expected;
    const totals = categoryTotals(categoryComparison, (bought ?? last).item);

    totals.usual += expected;

    if (!bought) {
      changes.push(
        change(key, last, 'missing', {
          difference: -expected,
          quantityEffect: -expected,
          usualQuantity: quantity,
        }),
      );
      continue;
    }

    const { paid, difference } = boughtChange(key, bought, expected, typical);

    compared += paid;
    totals.compared += paid;

    if (difference) {
      changes.push(difference);
    }
  }

  return { changes, usual, compared, hasUsualPurchase, categoryComparison };
}

/** Compare a saved receipt with the current, decrypted records from its own space. */
export function compareShoppingExpense(
  expense: ShoppingExpense,
  history: Iterable<ShoppingExpense>,
  overrides: ShoppingOverrides = defaultOverrides,
): ShoppingComparison {
  if (expense.voided || !expense.items?.length) {
    return { status: 'insufficient-history' };
  }

  const past = readHistory(expense, history, overrides);

  if (!past) {
    return { status: 'limited-history' };
  }

  if (past.dayCount < minimumPurchaseDays) {
    return { status: 'insufficient-history' };
  }

  const current = currentPurchases(expense.items, expense.id, overrides);

  const { changes, usual, compared, hasUsualPurchase, categoryComparison } = compareDueItems(
    expense,
    current,
    past,
    overrides,
  );
  const { purchasesByName, sameDayNames, excludedNames } = past;

  if (!hasUsualPurchase) {
    const hasRhythm = [...purchasesByName.values()].some(({ size }) => size >= minimumPurchaseDays);

    return { status: hasRhythm ? 'nothing-due' : 'insufficient-history' };
  }

  let firstPurchaseTotal = 0n;

  for (const [key, purchase] of current) {
    if (!purchasesByName.has(key) && !sameDayNames.has(key) && !excludedNames.has(key)) {
      firstPurchaseTotal += purchase.amount;
      categoryTotals(categoryComparison, purchase.item).compared += purchase.amount;

      if (purchase.amount > 0n) {
        changes.push(change(key, purchase, 'first', { difference: purchase.amount }));
      }
    }
  }

  const total = BigInt(expense.amountMinor);
  const comparedTotal = compared + firstPurchaseTotal;

  changes.sort(
    (left, right) =>
      order(abs(BigInt(right.differenceMinor)), abs(BigInt(left.differenceMinor))) ||
      (left.key < right.key ? -1 : Number(left.key > right.key)),
  );

  const missing = changes.find(({ reason }) => reason === 'missing');
  const mostChanged = changes
    .filter(({ reason, differenceMinor }) => reason !== 'missing' && differenceMinor !== '0')
    .slice(0, 3);
  const difference = comparedTotal - usual;
  const visible = mostChanged.reduce(
    (sum, item) => sum + BigInt(item.differenceMinor),
    missing ? BigInt(missing.differenceMinor) : 0n,
  );

  return {
    status: 'compared',
    headline: comparedTotal * 5n >= total * 4n,
    usualMinor: usual.toString(),
    comparedMinor: comparedTotal.toString(),
    differenceMinor: difference.toString(),
    outsideComparisonMinor: (total - comparedTotal).toString(),
    remainderMinor: (difference - visible).toString(),
    mostChanged,
    missing,
    changes,
    categoryComparison,
  };
}

function isPersonalPurchase(entry: Ledger['movements'][number]): boolean {
  return movementKind(entry) === 'expense' && entry.pendingHouseholdCopy?.kind !== 'contribution';
}

export function comparePersonalShoppingExpense(
  ledger: Ledger,
  entry: Ledger['movements'][number],
  currency: Currency,
  overrides?: ShoppingOverrides,
): ShoppingComparison | undefined {
  const { id, movement, voided } = entry;

  if (movement.kind !== 'expense' || !isPersonalPurchase(entry)) {
    return undefined;
  }

  const accounts = new Set(
    ledger.accounts.filter((account) => account.currency === currency).map((account) => account.id),
  );

  function* history(): Iterable<ShoppingExpense> {
    for (const prior of ledger.movements) {
      if (
        prior.movement.kind === 'expense' &&
        prior.movement.items?.length &&
        accounts.has(prior.movement.accountId) &&
        isPersonalPurchase(prior)
      ) {
        yield { ...prior.movement, id: prior.id, voided: prior.voided, currency };
      }
    }
  }

  return compareShoppingExpense({ ...movement, id, currency, voided }, history(), overrides);
}
