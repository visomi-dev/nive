import { z } from 'zod';

import { budgetPeriodContaining, budgetPeriodKind, budgetPeriodSchema, type BudgetPeriod } from './budget-period';
import { budgetsForPeriod, proposeCarryovers } from './budgets';
import { movementReportKind, movementReportKindSchema } from './household-movements';
import {
  currency as currencySchema,
  ledgerLabel,
  listMovements,
  movementNote,
  positiveMinor,
  type Currency,
  type Ledger,
} from './ledger';
import { accountBalances, forHousehold, forHouseholdSchema } from './ledger-queries';

const nonNegativeTotal = z.string().regex(/^(0|[1-9][0-9]*)$/);
const signedTotal = z.string().regex(/^(0|-?[1-9][0-9]*)$/);

export const dailySummarySchema = z.strictObject({
  balances: z.array(z.strictObject({ currency: currencySchema, balanceMinor: signedTotal })),
  available: z.array(
    z.strictObject({
      currency: currencySchema,
      periods: z.array(budgetPeriodSchema),
      plannedMinor: nonNegativeTotal,
      carryoverMinor: signedTotal,
      spentMinor: nonNegativeTotal,
      availableMinor: nonNegativeTotal,
      overspentMinor: nonNegativeTotal,
    }),
  ),
  forHousehold: forHouseholdSchema,
  pending: z.number().int().nonnegative(),
  recent: z
    .array(
      z.strictObject({
        id: z.uuid(),
        date: z.iso.date(),
        kind: movementReportKindSchema,
        note: movementNote,
        amountMinor: positiveMinor,
        currency: currencySchema,
        accountName: ledgerLabel,
        category: ledgerLabel.optional(),
      }),
    )
    .max(5),
});
export type DailySummary = z.infer<typeof dailySummarySchema>;

function balancesByCurrency(ledger: Ledger, today: string): DailySummary['balances'] {
  const totals = new Map<Currency, bigint>();

  for (const { currency, balanceMinor, archived } of accountBalances(ledger, today)) {
    if (!archived) {
      totals.set(currency, (totals.get(currency) ?? 0n) + BigInt(balanceMinor));
    }
  }

  return [...totals].map(([currency, amount]) => ({ currency, balanceMinor: amount.toString() }));
}

function availableByCurrency(ledger: Ledger, today: string): DailySummary['available'] {
  const totals = new Map<Currency, { planned: bigint; carryover: bigint; spent: bigint; periods: Set<BudgetPeriod> }>();

  for (const kind of budgetPeriodKind.options) {
    const period = budgetPeriodContaining(kind, today);

    for (const line of budgetsForPeriod(ledger, period, today)) {
      if (line.archived) {
        continue;
      }

      const row = totals.get(line.currency) ?? {
        planned: 0n,
        carryover: 0n,
        spent: 0n,
        periods: new Set<BudgetPeriod>(),
      };

      row.planned += BigInt(line.plannedMinor);
      row.carryover += BigInt(line.carryoverMinor);
      row.spent += BigInt(line.spentMinor);
      row.periods.add(period);
      totals.set(line.currency, row);
    }
  }

  return [...totals].map(([currency, { planned, carryover, spent, periods }]) => {
    const available = planned + carryover - spent;

    return {
      currency,
      periods: [...periods],
      plannedMinor: planned.toString(),
      carryoverMinor: carryover.toString(),
      spentMinor: spent.toString(),
      availableMinor: (available < 0n ? 0n : available).toString(),
      overspentMinor: (available < 0n ? -available : 0n).toString(),
    };
  });
}

function recentMovements(ledger: Ledger, today: string): DailySummary['recent'] {
  const accounts = new Map(ledger.accounts.map((account) => [account.id, account]));

  // The stable sort preserves reverse insertion order for movements with the same date.
  return listMovements(ledger)
    .filter(({ movement, voided }) => !voided && movement.date <= today)
    .reverse()
    .sort((left, right) => right.movement.date.localeCompare(left.movement.date, 'en'))
    .slice(0, 5)
    .map((entry) => {
      const {
        id,
        movement: { accountId, date, note, amountMinor },
        category,
      } = entry;
      const { name: accountName, currency } = accounts.get(accountId)!;

      return { id, date, kind: movementReportKind(entry), note, amountMinor, currency, accountName, category };
    });
}

export async function dailySummary(ledger: Ledger, today: string): Promise<DailySummary> {
  const proposals = await proposeCarryovers(ledger, today);

  return {
    balances: balancesByCurrency(ledger, today),
    available: availableByCurrency(ledger, today),
    forHousehold: forHousehold(ledger, today.slice(0, 7), today),
    pending: proposals.length,
    recent: recentMovements(ledger, today),
  };
}
