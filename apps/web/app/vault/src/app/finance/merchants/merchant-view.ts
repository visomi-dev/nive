import {
  maxMerchantLinks,
  merchantExpenseMatch,
  merchantMatcher,
  merchantName,
  merchantReports,
  merchantWritesEnabled,
  type Currency,
  type Merchant,
  type MerchantChange,
  type MerchantExpense,
  type MerchantIssuer,
} from '@nive/finance';

export type MerchantChoice = { merchantId: string } | { name: string };
export type MerchantSelection = MerchantChoice | null;
export type NewExpenseMerchant = { id: string; name: string };

export function expenseMerchantChoice(choice: MerchantSelection | undefined) {
  if (!choice) {
    return { merchantId: choice };
  }

  if ('merchantId' in choice) {
    return { merchantId: choice.merchantId };
  }

  const id = crypto.randomUUID();

  return { merchantId: id, newMerchant: { id, name: choice.name } };
}

export function copyMerchantOption(value: string | undefined, hasPersonalMerchant: boolean): string {
  return value ?? (hasPersonalMerchant ? '' : 'none');
}

export function copyMerchantChoice(
  merchants: readonly { id: string }[],
  value: string | undefined,
  enteredName: string | undefined,
): MerchantSelection | undefined {
  if (value === 'none') {
    return null;
  }

  if (value === 'new') {
    const name = merchantName.safeParse(enteredName).data;

    return name ? { name } : undefined;
  }

  return value && merchants.some(({ id }) => id === value) ? { merchantId: value } : undefined;
}

export type MerchantDirectory = {
  merchants: readonly Merchant[];
  expenses: readonly MerchantExpense[];
  currencies: readonly Currency[];
};

export type MerchantSave = (
  change: MerchantChange,
  id: string,
  expected: MerchantDirectory,
  beforeWrite?: () => void,
) => Promise<void>;

export function quarterStart(date: string): string {
  const month = 1 + 3 * Math.floor((Number(date.slice(5, 7)) - 1) / 3);

  return `${date.slice(0, 4)}-${String(month).padStart(2, '0')}`;
}

export function quarterEnd(quarter: string): string {
  const endMonth = Number(quarter.slice(5)) + 2;

  return `${quarter.slice(0, 4)}-${String(endMonth).padStart(2, '0')}-${endMonth === 6 || endMonth === 9 ? 30 : 31}`;
}

export function merchantDirectoryVisible(merchants: readonly Merchant[]): boolean {
  return merchantWritesEnabled || merchants.length > 0;
}

export function merchantDirectoryWritable(canSave: boolean): boolean {
  return merchantWritesEnabled && canSave;
}

export function merchantExpenseSuggestion(
  match: ReturnType<typeof merchantMatcher>,
  name: string,
  issuer?: MerchantIssuer,
) {
  const result = merchantExpenseMatch(match, name, issuer);

  return result.automatic ? { merchantId: result.automatic, reason: 'exact' as const } : result.suggestions[0];
}

export function merchantReviewGroups(expenses: readonly MerchantExpense[], merchants: readonly Merchant[]) {
  const matcher = merchantMatcher(merchants);
  const groups = new Map<string, { merchant: Merchant; expenses: MerchantExpense[] }>();
  const directory = new Map(merchants.map((merchant) => [merchant.id, merchant]));

  for (const expense of expenses) {
    if (expense.merchantId || expense.voided) {
      continue;
    }

    const candidate = merchantExpenseSuggestion(matcher, expense.label, expense.issuer);
    const merchant = candidate && directory.get(candidate.merchantId);

    if (merchant) {
      const key = `${merchant.id}:${expense.currency}`;
      const group = groups.get(key) ?? { merchant, expenses: [] };

      group.expenses.push(expense);
      groups.set(key, group);
    }
  }

  return [...groups.values()].flatMap(({ merchant, expenses: matches }) => {
    const batches = [];

    for (let start = 0; start < matches.length; start += maxMerchantLinks) {
      const batch = matches.slice(start, start + maxMerchantLinks);
      const totals = merchantReports(batch)[0];

      batches.push({ merchant, expenses: batch, ...totals });
    }

    return batches;
  });
}
