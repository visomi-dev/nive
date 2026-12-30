import { z } from 'zod';

import { accountRecord, currency, signedTotalMinor, type Currency } from './accounts';
import { budgetPeriodContaining } from './budget-period';
import { expenseCategoryAmounts, expenseItemHistory } from './expense-items';
import { movementKind, movementReportKind } from './household-movements';
import { accountAmounts, listMovements, movementFilters, period, type Ledger } from './ledger';
import { spendingSeries } from './spending-series';

const balance = accountRecord.omit({ openingMinor: true }).extend({ balanceMinor: signedTotalMinor });

const householdTotalSchema = z.strictObject({ currency, minor: signedTotalMinor });

export const forHouseholdSchema = z.strictObject({
  totals: z.array(householdTotalSchema),
  accounts: z.array(householdTotalSchema.extend({ accountId: z.uuid(), accountName: balance.shape.name })),
});

export function forHousehold(ledger: Ledger, month: string, through?: string): z.infer<typeof forHouseholdSchema> {
  const amounts = new Map<string, bigint>();
  const totals = new Map<Currency, bigint>();

  for (const { movement, voided } of listMovements(ledger, { month, kind: 'household-expense' })) {
    if (!voided && (through === undefined || movement.date <= through)) {
      amounts.set(movement.accountId, (amounts.get(movement.accountId) ?? 0n) + BigInt(movement.amountMinor));
    }
  }

  const accounts = ledger.accounts.flatMap(({ id, name, currency: code }) => {
    const amount = amounts.get(id);

    if (amount === undefined) {
      return [];
    }

    totals.set(code, (totals.get(code) ?? 0n) + amount);

    return [{ accountId: id, accountName: name, currency: code, minor: amount.toString() }];
  });

  return { totals: [...totals].map(([code, minor]) => ({ currency: code, minor: minor.toString() })), accounts };
}

export const summarySchema = z.strictObject({
  month: period,
  accounts: z.array(balance).max(100),
  forHousehold: forHouseholdSchema,
  totals: z.array(z.strictObject({ currency, incomeMinor: signedTotalMinor, expenseMinor: signedTotalMinor })).max(5),
});

export function accountBalances(ledger: Ledger, asOf?: string): z.infer<typeof balance>[] {
  const amounts = accountAmounts(ledger, asOf);

  return ledger.accounts.map(({ openingMinor: _openingMinor, ...account }) => ({
    ...account,
    balanceMinor: amounts.get(account.id)!.toString(),
  }));
}

function monthlyPeriod(month: string) {
  return budgetPeriodContaining('monthly', `${period.parse(month)}-01`);
}

export function closingBalances(ledger: Ledger, month?: string): z.infer<typeof balance>[] {
  return accountBalances(ledger, month === undefined ? undefined : monthlyPeriod(month).end);
}

export function movementBalances(ledger: Ledger, filters: z.infer<typeof movementFilters> = {}) {
  const { month, ...selection } = movementFilters.parse(filters);
  const start = month === undefined ? undefined : monthlyPeriod(month).start;
  const prior = start ? ledger.movements.filter(({ movement }) => movement.date < start) : [];
  const starting = accountBalances({ ...ledger, movements: prior });
  const ending = closingBalances(ledger, month);
  const matched = Object.values(selection).some(Boolean)
    ? accountBalances({
        ...ledger,
        accounts: ledger.accounts.map((account) => ({ ...account, openingMinor: '0' })),
        movements: listMovements(ledger, filters),
      })
    : [];

  return ending.flatMap((account, index) => {
    if (selection.accountId && account.id !== selection.accountId) {
      return [];
    }

    const opening = starting[index].balanceMinor;

    return [
      {
        ...account,
        opening,
        change: (BigInt(account.balanceMinor) - BigInt(opening)).toString(),
        matched: matched[index]?.balanceMinor,
      },
    ];
  });
}

function spendingKind(entry: Ledger['movements'][number]) {
  const kind = movementReportKind(entry);

  return !entry.voided && (kind === 'income' || kind === 'expense') ? kind : undefined;
}

export function summarize(ledger: Ledger, month: string): z.infer<typeof summarySchema> {
  const totals = new Map<Currency, { income: bigint; expense: bigint }>(
    ledger.accounts.map((account) => [account.currency, { income: BigInt(0), expense: BigInt(0) }]),
  );
  const currencies = new Map(ledger.accounts.map((account) => [account.id, account.currency]));

  for (const entry of listMovements(ledger, { month })) {
    const { movement } = entry;
    const kind = spendingKind(entry);

    if (!kind) {
      continue;
    }

    const code = currencies.get(movement.accountId);

    if (!code) {
      throw new Error('account_missing');
    }

    totals.get(code)![kind] += BigInt(movement.amountMinor);
  }

  return summarySchema.parse({
    month,
    accounts: closingBalances(ledger, month),
    forHousehold: forHousehold(ledger, month),
    totals: [...totals].map(([code, { income, expense }]) => ({
      currency: code,
      incomeMinor: income.toString(),
      expenseMinor: expense.toString(),
    })),
  });
}

export function personalMonths(ledger: Ledger) {
  const currencies = new Map(ledger.accounts.map(({ id, currency: code }) => [id, code]));
  const months = new Map<string, Map<Currency, bigint>>();

  for (const entry of ledger.movements) {
    const { accountId, date, amountMinor } = entry.movement;
    const code = currencies.get(accountId);

    if (!code) {
      throw new Error('account_missing');
    }

    const month = date.slice(0, 7);
    const spending = months.get(month) ?? new Map<Currency, bigint>();
    const amount = spendingKind(entry) === 'expense' ? BigInt(amountMinor) : 0n;

    spending.set(code, (spending.get(code) ?? 0n) + amount);
    months.set(month, spending);
  }

  return [...months]
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([month, spending]) => ({
      month,
      totals: [...spending]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([code, minor]) => ({ currency: code, minor: minor.toString() })),
    }));
}

export function personalSpending(ledger: Ledger) {
  const currencies = new Map(ledger.accounts.map(({ id, currency: code }) => [id, code]));

  function* expenses() {
    for (const entry of ledger.movements) {
      const { movement, voided } = entry;
      const { accountId, date, amountMinor } = movement;
      const code = currencies.get(accountId);

      if (!code) {
        throw new Error('account_missing');
      }

      if (movement.kind === 'expense' && spendingKind(entry) === 'expense') {
        yield { date, currency: code, groups: expenseCategoryAmounts(movement, entry.category) };
      } else if (!voided && movementReportKind(entry) === 'household-expense') {
        yield { date, currency: code, shared: BigInt(amountMinor) };
      }
    }
  }

  return spendingSeries(expenses());
}

export function categoryExpenses(ledger: Ledger, accountId: string, category: string) {
  return ledger.movements.flatMap((entry) => {
    const { movement, voided } = entry;

    if (
      voided ||
      movement.accountId !== accountId ||
      movement.kind !== 'expense' ||
      movementReportKind(entry) !== 'expense'
    ) {
      return [];
    }

    const amount = expenseCategoryAmounts(movement, entry.category).get(category);

    return amount === undefined ? [] : [{ ...entry, categoryAmountMinor: amount.toString() }];
  });
}

export function categoryMovements(ledger: Ledger, accountId: string, category: string, months: readonly string[]) {
  return categoryExpenses(ledger, accountId, category).filter(({ movement }) =>
    months.includes(movement.date.slice(0, 7)),
  );
}

export function categorySpending(
  ledger: Ledger,
  accountId: string,
  category: string,
  months: readonly string[],
): string {
  return categoryMovements(ledger, accountId, category, months)
    .reduce((sum, entry) => sum + BigInt(entry.categoryAmountMinor), BigInt(0))
    .toString();
}

export function personalItemHistory(ledger: Ledger, name: string, from: string, through: string) {
  const accounts = new Map(ledger.accounts.map(({ id, currency: code }) => [id, code]));
  const expenses = ledger.movements.flatMap((entry) => {
    const { movement } = entry;

    const code = accounts.get(movement.accountId);

    return code &&
      !entry.voided &&
      movement.kind === 'expense' &&
      movement.items?.length &&
      movementKind(entry) === 'expense'
      ? [{ ...movement, code }]
      : [];
  });
  const currencies = new Set(expenses.map(({ code }) => code));

  return [...currencies].flatMap((code) => {
    const history = expenseItemHistory(
      expenses.filter((expense) => expense.code === code),
      name,
      from,
      through,
    );

    return history ? [{ currency: code, ...history }] : [];
  });
}
