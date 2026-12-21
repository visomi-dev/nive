import { z } from 'zod';

import { accountRecord, currency, signedTotalMinor, type Currency } from './accounts';
import { budgetPeriodContaining } from './budget-period';
import { movementKind } from './household-movements';
import { listMovements, movementFilters, period, type Ledger } from './ledger';

const balance = accountRecord.omit({ openingMinor: true }).extend({ balanceMinor: signedTotalMinor });

export const summarySchema = z.strictObject({
  month: period,
  accounts: z.array(balance).max(100),
  totals: z.array(z.strictObject({ currency, incomeMinor: signedTotalMinor, expenseMinor: signedTotalMinor })).max(5),
});

export function accountBalances(ledger: Ledger, asOf?: string): z.infer<typeof balance>[] {
  const date = asOf === undefined ? undefined : z.iso.date().parse(asOf);
  const amounts = new Map(ledger.accounts.map((account) => [account.id, BigInt(account.openingMinor)]));
  const currencies = new Map(ledger.accounts.map((account) => [account.id, account.currency]));

  for (const { movement, voided } of ledger.movements) {
    if (voided || (date && movement.date > date)) {
      continue;
    }

    const amount = BigInt(movement.amountMinor);
    const source = amounts.get(movement.accountId);

    if (source === undefined) {
      throw new Error('account_missing');
    }

    amounts.set(movement.accountId, source + (movement.kind === 'income' ? amount : -amount));

    if (movement.kind === 'transfer') {
      const destination = amounts.get(movement.destinationId);

      if (destination === undefined || currencies.get(movement.accountId) !== currencies.get(movement.destinationId)) {
        throw new Error('transfer_invalid');
      }

      amounts.set(movement.destinationId, destination + amount);
    }
  }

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

export function summarize(ledger: Ledger, month: string): z.infer<typeof summarySchema> {
  const totals = new Map<Currency, { income: bigint; expense: bigint }>(
    ledger.accounts.map((account) => [account.currency, { income: BigInt(0), expense: BigInt(0) }]),
  );
  const currencies = new Map(ledger.accounts.map((account) => [account.id, account.currency]));

  for (const entry of listMovements(ledger, { month })) {
    const { movement, voided } = entry;
    const kind = movementKind(entry);

    if (voided || kind === 'transfer') {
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
    totals: [...totals].map(([code, { income, expense }]) => ({
      currency: code,
      incomeMinor: income.toString(),
      expenseMinor: expense.toString(),
    })),
  });
}

export function categoryExpenses(ledger: Ledger, accountId: string, category: string) {
  return ledger.movements.filter(
    (entry) =>
      !entry.voided &&
      entry.category === category &&
      entry.movement.accountId === accountId &&
      movementKind(entry) === 'expense',
  );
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
    .reduce((sum, entry) => sum + BigInt(entry.movement.amountMinor), BigInt(0))
    .toString();
}
