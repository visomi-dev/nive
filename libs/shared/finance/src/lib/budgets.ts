import { z } from 'zod';

import { budgetChainKey, budgetLinePeriod, nextBudgetPeriod, type BudgetPeriod } from './budget-period';
import { canonicalFinanceInput, sha256 } from './digest';
import { carryoverProposal, formatMoney, type BudgetLine, type CarryoverProposal, type Ledger } from './ledger';

type BudgetSlot = {
  accountId: string;
  category: string;
  period: BudgetPeriod;
  budget?: BudgetLine;
  incoming?: CarryoverProposal;
  outgoing?: CarryoverProposal;
};

function budgetSlots(ledger: Ledger): BudgetSlot[] {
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

  return [...slots.values()];
}

function budgetDetails(ledger: Ledger, slot: BudgetSlot) {
  const { accountId, category, period, budget, incoming } = slot;
  const account = ledger.accounts.find(({ id }) => id === accountId);

  if (!account) {
    return undefined;
  }

  const expenses = ledger.movements
    .filter(
      ({ movement, category: movementCategory, voided }) =>
        !voided &&
        movement.kind === 'expense' &&
        movement.accountId === accountId &&
        movementCategory === category &&
        movement.date >= period.start &&
        movement.date <= period.end,
    )
    .map(({ id, movement }) => ({ id, date: movement.date, amountMinor: movement.amountMinor }));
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

export function budgetsForPeriod(ledger: Ledger, period: BudgetPeriod) {
  return budgetSlots(ledger)
    .filter((slot) => slot.period.kind === period.kind && slot.period.start === period.start)
    .flatMap((slot) => {
      const details = budgetDetails(ledger, slot);

      return details ? [{ ...slot, ...details.amounts, archived: details.archived }] : [];
    });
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
  const first = new Map<string, BudgetSlot>();

  for (const slot of budgetSlots(ledger)) {
    if (slot.outgoing || slot.period.end >= today || (!slot.budget && slot.incoming?.availableMinor === '0')) {
      continue;
    }

    const key = budgetChainKey(slot.accountId, slot.category);
    const previous = first.get(key);

    if (
      (!onlyChain || key === onlyChain) &&
      slot.period.start > (closedThrough.get(key) ?? '') &&
      (!previous || slot.period.start < previous.period.start)
    ) {
      first.set(key, slot);
    }
  }

  return Promise.all(
    [...first.keys()].sort().flatMap((key) => {
      const slot = first.get(key)!;
      const details = budgetDetails(ledger, slot);

      if (!details || details.archived) {
        return [];
      }

      const line = { ...details.amounts, source: slot.period, destination: nextBudgetPeriod(slot.period) };
      const expenses = details.expenses.sort((left, right) => left.id.localeCompare(right.id, 'en'));
      const digest = sha256(
        canonicalFinanceInput({ line, expenses, incoming: slot.incoming?.digest, budget: slot.budget }),
      );

      return [digest.then((value) => ({ ...line, digest: value }))];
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
