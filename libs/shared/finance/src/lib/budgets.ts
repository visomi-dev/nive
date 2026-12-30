import { z } from 'zod';

import {
  budgetChainKey,
  budgetLinePeriod,
  budgetPeriodContaining,
  nextBudgetPeriod,
  type BudgetPeriod,
} from './budget-period';
import type { debtPaymentLine, DebtPlanRevision } from './debt-plan-schema';
import { approvedDebtPayments, debtDueDate } from './debt-plans';
import { canonicalFinanceInput, sha256 } from './digest';
import { movementReportKind } from './household-movements';
import {
  carryoverProposal,
  formatMoney,
  type BudgetLine,
  type CarryoverProposal,
  type Currency,
  type Ledger,
} from './ledger';
import { expenseCategoryAmounts } from './expense-items';
import { categoryExpenses } from './ledger-queries';
import { goalContributionsForPeriod } from './goal-contributions';

type BudgetSlot = {
  accountId: string;
  category: string;
  period: BudgetPeriod;
  budget?: BudgetLine;
  incoming?: CarryoverProposal;
  outgoing?: CarryoverProposal;
};

function budgetSlots(ledger: Ledger, today: string): BudgetSlot[] {
  const slots = new Map<string, BudgetSlot>();
  const slot = (accountId: string, category: string, period: BudgetPeriod) => {
    const key = JSON.stringify([accountId, category, period.kind, period.start]);
    const entry = slots.get(key) ?? { accountId, category, period };

    slots.set(key, entry);

    return entry;
  };

  for (const budget of ledger.budgets) {
    slot(budget.accountId, budget.category, budgetLinePeriod(budget)).budget = budget;
  }

  for (const approved of ledger.carryovers ?? []) {
    slot(approved.accountId, approved.category, approved.source).outgoing = approved;
    slot(approved.accountId, approved.category, approved.destination).incoming = approved;
  }

  const starts = new Map<string, BudgetPeriod>();

  for (const { accountId, category, period } of slots.values()) {
    const key = budgetChainKey(accountId, category);
    const first = starts.get(key);

    if (!first || period.start < first.start) {
      starts.set(key, period);
    }
  }

  for (const { accountId, category, period } of expenseBudgetPeriods(ledger, starts, today)) {
    slot(accountId, category, period);
  }

  return [...slots.values()];
}

function* expenseBudgetPeriods(ledger: Ledger, starts: ReadonlyMap<string, BudgetPeriod>, today: string) {
  for (const entry of ledger.movements) {
    const { movement, voided } = entry;

    if (voided || movement.kind !== 'expense' || movementReportKind(entry) !== 'expense' || movement.date > today) {
      continue;
    }

    for (const category of expenseCategoryAmounts(movement, entry.category).keys()) {
      const first = category ? starts.get(budgetChainKey(movement.accountId, category)) : undefined;

      if (category && first && movement.date >= first.start) {
        yield {
          accountId: movement.accountId,
          category,
          period: budgetPeriodContaining(first.kind, movement.date),
        };
      }
    }
  }
}

function budgetDetails(ledger: Ledger, slot: BudgetSlot, today: string) {
  const { accountId, category, period, budget, incoming, outgoing } = slot;
  const account = ledger.accounts.find(({ id }) => id === accountId);

  if (!account) {
    return undefined;
  }

  const end = budget || incoming || outgoing || period.end <= today ? period.end : today;
  const expenses = categoryExpenses(ledger, accountId, category)
    .filter(({ movement: { date } }) => date >= period.start && date <= end)
    .map(({ id, movement, categoryAmountMinor }) => ({ id, date: movement.date, amountMinor: categoryAmountMinor }));
  const planned = BigInt(budget?.limitMinor ?? '0');
  const carryover = BigInt(incoming?.availableMinor ?? '0');
  const spent = expenses.reduce((sum, { amountMinor }) => sum + BigInt(amountMinor), 0n);

  return {
    amounts: {
      accountId,
      accountName: account.name,
      category,
      currency: account.currency,
      plannedMinor: planned.toString(),
      carryoverMinor: carryover.toString(),
      spentMinor: spent.toString(),
      availableMinor: (planned + carryover - spent).toString(),
    },
    archived: account.archived ?? false,
    expenses,
  };
}

export function budgetsForPeriod(ledger: Ledger, period: BudgetPeriod, today: string) {
  return budgetSlots(ledger, today)
    .filter((slot) => slot.period.kind === period.kind && slot.period.start === period.start)
    .flatMap((slot) => {
      const details = budgetDetails(ledger, slot, today);

      return details ? [{ ...slot, ...details.amounts, archived: details.archived }] : [];
    });
}

export function effectiveDebtPlans(ledger: Ledger, month: string) {
  const effective = new Map<Currency, DebtPlanRevision>();

  for (const plan of ledger.debtPlans ?? []) {
    if (plan.startMonth <= month && plan.startMonth > (effective.get(plan.currency)?.startMonth ?? '')) {
      effective.set(plan.currency, plan);
    }
  }

  return effective.values();
}

export function debtTransfersInPeriod(ledger: Ledger, period: BudgetPeriod, month: string, today: string) {
  const transfers = new Map<string, bigint>();
  const end = today < period.end ? today : period.end;

  for (const { movement, voided } of ledger.movements) {
    if (
      !voided &&
      movement.kind === 'transfer' &&
      movement.date.startsWith(month) &&
      movement.date >= period.start &&
      movement.date <= end
    ) {
      const previous = transfers.get(movement.destinationId) ?? 0n;

      transfers.set(movement.destinationId, previous + BigInt(movement.amountMinor));
    }
  }

  return transfers;
}

function monthlyDebtPayments(ledger: Ledger, period: BudgetPeriod, month: string, today: string) {
  const plans = [...effectiveDebtPlans(ledger, month)].filter((plan) => 'debts' in plan);

  if (!plans.length) {
    return [];
  }

  const transfers = debtTransfersInPeriod(ledger, period, month, today);

  return plans.flatMap((plan) => {
    const payments = approvedDebtPayments(plan).get(month);

    return plan.debts.flatMap(({ accountId, accountName, profile }) => {
      const due = debtDueDate(month, profile.paymentDay);
      const planned = due >= period.start && due <= period.end ? (payments?.get(accountId) ?? 0n) : 0n;
      const paid = transfers.get(accountId) ?? 0n;

      return planned > 0n || paid > 0n ? [{ accountId, accountName, currency: plan.currency, planned, paid }] : [];
    });
  });
}

export function debtPaymentsForPeriod(
  ledger: Ledger,
  period: BudgetPeriod,
  today: string,
): z.infer<typeof debtPaymentLine>[] {
  const rows = new Map<string, { accountName: string; currency: Currency; planned: bigint; paid: bigint }>();
  const months = [...new Set([period.start.slice(0, 7), period.end.slice(0, 7)])];

  for (const { accountId, planned, paid, ...account } of months.flatMap((month) =>
    monthlyDebtPayments(ledger, period, month, today),
  )) {
    const previous = rows.get(accountId);

    rows.set(accountId, {
      ...account,
      planned: (previous?.planned ?? 0n) + planned,
      paid: (previous?.paid ?? 0n) + paid,
    });
  }

  return [...rows].map(([accountId, { accountName, currency, planned, paid }]) => ({
    accountId,
    accountName,
    currency,
    plannedMinor: planned.toString(),
    paidMinor: paid.toString(),
    remainingMinor: (planned > paid ? planned - paid : 0n).toString(),
  }));
}

export function budgetViewForPeriod(ledger: Ledger, period: BudgetPeriod, today: string) {
  return {
    period,
    budgets: budgetsForPeriod(ledger, period, today),
    debtPayments: debtPaymentsForPeriod(ledger, period, today),
    goalContributions: goalContributionsForPeriod(ledger, period, today),
  };
}

function closedBudgetChains(ledger: Ledger) {
  const closedThrough = new Map<string, string>();

  for (const record of ledger.carryovers ?? []) {
    const key = budgetChainKey(record.accountId, record.category);

    if (record.source.start > (closedThrough.get(key) ?? '')) {
      closedThrough.set(key, record.source.start);
    }
  }

  return closedThrough;
}

async function pendingCarryovers(ledger: Ledger, today: string, onlyChain?: string): Promise<CarryoverProposal[]> {
  z.iso.date().parse(today);

  const closedThrough = closedBudgetChains(ledger);

  // An unresolved predecessor can change the next period's balance. Review each chain oldest first.
  const first = new Map<string, { slot: BudgetSlot; details: NonNullable<ReturnType<typeof budgetDetails>> }>();

  for (const slot of budgetSlots(ledger, today)) {
    if (slot.outgoing || slot.period.end >= today) {
      continue;
    }

    const key = budgetChainKey(slot.accountId, slot.category);
    const previous = first.get(key);

    if (
      (!onlyChain || key === onlyChain) &&
      slot.period.start > (closedThrough.get(key) ?? '') &&
      (!previous || slot.period.start < previous.slot.period.start)
    ) {
      const details = budgetDetails(ledger, slot, today);

      if (
        details &&
        !details.archived &&
        (slot.budget || details.amounts.carryoverMinor !== '0' || details.expenses.length)
      ) {
        first.set(key, { slot, details });
      }
    }
  }

  return Promise.all(
    [...first.keys()].sort().map((key) => {
      const { slot, details } = first.get(key)!;
      const line = { ...details.amounts, source: slot.period, destination: nextBudgetPeriod(slot.period) };
      const expenses = details.expenses.sort((left, right) => left.id.localeCompare(right.id, 'en'));
      const digest = sha256(
        canonicalFinanceInput({ line, expenses, incoming: slot.incoming?.digest, budget: slot.budget }),
      );

      return digest.then((value) => ({ ...line, digest: value }));
    }),
  );
}

export function proposeCarryovers(ledger: Ledger, today: string): Promise<CarryoverProposal[]> {
  return pendingCarryovers(ledger, today);
}

export async function applyCarryover(ledger: Ledger, input: CarryoverProposal, today: string): Promise<Ledger> {
  const proposal = carryoverProposal.parse(input);
  const matches = (record: CarryoverProposal) => canonicalFinanceInput(record) === canonicalFinanceInput(proposal);

  if (ledger.carryovers?.some(matches)) {
    return ledger;
  }

  const [current] = await pendingCarryovers(ledger, today, budgetChainKey(proposal.accountId, proposal.category));

  if (!current || !matches(current)) {
    throw new Error('carryover_stale');
  }

  return { ...ledger, carryovers: [...(ledger.carryovers ?? []), current] };
}

export function carryoverExplanation(line: CarryoverProposal): string {
  const money = (amount: string) => `${line.currency} ${formatMoney(amount, line.currency)}`;

  return (
    `${line.accountName} · ${line.category} · ${line.source.start} to ${line.source.end}: ` +
    `planned ${money(line.plannedMinor)} plus incoming carryover ${money(line.carryoverMinor)} ` +
    `minus spent ${money(line.spentMinor)} equals ${money(line.availableMinor)} carried to ` +
    `${line.destination.start} to ${line.destination.end}.`
  );
}
