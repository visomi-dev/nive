import { z } from 'zod';

import {
  type accountInput,
  accountRecord,
  currency,
  ledgerLabel,
  legacyAccount,
  positiveMinor,
  type Currency,
} from './accounts';
import {
  budgetLinePeriod,
  budgetPeriodContaining,
  budgetPeriodKind,
  budgetPeriodSchema,
  validBudgetPeriod,
  type BudgetPeriodKind,
} from './budget-period';
import * as cfdi from './cfdi-evidence';
import { debtPlanRevision } from './debt-plan-schema';
import { householdCopySchema, householdLinkSchema, movementKind } from './household-movements';
import { hasIncompatibleImportSheets, importReceipt, movementImportSource } from './import-evidence';
import { maxLedgerMovements, requireLedgerMovementCapacity } from './ledger-capacity';
import { accountValuation, goalContributionPlan, savingsGoal, savingsWriteReferences } from './savings-goal-schema';

export {
  fileImportIdentity,
  importPlanPosition,
  importReceipt,
  importRowOutcome,
  importSource,
  importSourceIdentity,
  transferImportSide,
  type ImportReceipt,
  type ImportRowOutcome,
  type ImportSource,
  type ImportSourceIdentity,
  type MovementImportSource,
} from './import-evidence';

export const personalLedgerObjectId = '8d1d93a7-0c32-4cea-9e21-729ba9e87cc1';

export {
  accountInput,
  accountProfile,
  accountRecord,
  currency,
  distinctLedgerLabel,
  formatMoney,
  isSavingsDestination,
  ledgerLabel,
  parseMoney,
  positiveMinor,
  type AccountProfile,
  type Currency,
} from './accounts';

export const movementNote = z.string().trim().max(140);
export const period = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/);

const movementFields = {
  accountId: z.uuid(),
  amountMinor: positiveMinor,
  date: z.iso.date(),
  note: movementNote,
};

const transactionInput = z.strictObject({ ...movementFields, kind: z.enum(['income', 'expense']) });
const legacyTransfer = z.strictObject({ ...movementFields, kind: z.literal('transfer'), destinationId: z.uuid() });
const legacyMovement = z.discriminatedUnion('kind', [transactionInput, legacyTransfer]);

export const movementInput = z.discriminatedUnion('kind', [
  transactionInput,
  legacyTransfer.extend({ goalId: z.uuid().optional() }),
]);
export type MovementInput = z.infer<typeof movementInput>;

const movementRevision = z.strictObject({
  revision: z.number().int().nonnegative(),
  movement: movementInput,
  category: ledgerLabel.optional(),
});

export const movementRecord = z.strictObject({
  id: z.uuid(),
  movement: movementInput,
  category: ledgerLabel.optional(),
  sources: z.array(movementImportSource).max(32).optional(),
  householdLink: householdLinkSchema.optional(),
  pendingHouseholdCopy: householdCopySchema.optional(),
  voided: z.boolean().optional(),
  revision: z.number().int().positive().optional(),
  revisions: z.array(movementRevision).optional(),
});
const legacyMovementRecord = movementRecord.extend({
  movement: legacyMovement,
  revisions: z.array(movementRevision.extend({ movement: legacyMovement })).optional(),
});

export const budgetLine = z
  .strictObject({
    month: period.optional(),
    periodKind: budgetPeriodKind.optional(),
    periodStart: z.iso.date().optional(),
    category: ledgerLabel,
    limitMinor: positiveMinor,
    basisMonths: z.array(period).max(12),
  })
  .refine(validBudgetPeriod, { path: ['periodStart'], message: 'Use the first date of the budget period.' });
export const periodBudget = budgetLine.safeExtend({ accountId: z.uuid() });
export type BudgetLine = z.infer<typeof periodBudget>;

const total = z.string().regex(/^(0|-?[1-9][0-9]{0,22})$/);
const budgetAmounts = z.strictObject({
  accountId: z.uuid(),
  accountName: ledgerLabel,
  currency,
  category: ledgerLabel,
  plannedMinor: total,
  spentMinor: total,
  carryoverMinor: total,
  availableMinor: total,
});

export const carryoverProposal = budgetAmounts.extend({
  source: budgetPeriodSchema,
  destination: budgetPeriodSchema,
  digest: z.hash('sha256'),
});
export type CarryoverProposal = z.infer<typeof carryoverProposal>;

export const budgetPeriodLine = budgetAmounts.extend({
  period: budgetPeriodSchema,
  archived: z.boolean(),
  budget: periodBudget.optional(),
  incoming: carryoverProposal.optional(),
  outgoing: carryoverProposal.optional(),
});

const legacyWriteReference = z.union([
  z.strictObject({ accountId: z.uuid() }),
  z.strictObject({ movementId: z.uuid() }),
  z.strictObject({ listId: z.uuid() }),
  z.strictObject({ debtPlanCurrency: currency }),
]);

export const writeReference = z
  .union([...legacyWriteReference.options, ...savingsWriteReferences])
  .or(cfdi.ownerRfcWriteReference);
const writeReceipt = z.strictObject({
  requestId: z.uuid(),
  digest: z.hash('sha256'),
  valuationIntentDigest: z.hash('sha256').optional(),
  results: z.array(writeReference),
});

export const maxShoppingLists = 100;
export const maxShoppingItems = 200;

export const shoppingItem = z.strictObject({
  id: z.uuid(),
  name: ledgerLabel,
  estimateMinor: positiveMinor.optional(),
  purchaseMovementId: z.uuid().optional(),
});

export const shoppingList = z.strictObject({
  id: z.uuid(),
  name: ledgerLabel,
  accountId: z.uuid(),
  category: ledgerLabel,
  archived: z.boolean(),
  items: z.array(shoppingItem).max(maxShoppingItems),
});

const ledgerFields = {
  bootstrapDigest: z.hash('sha256').optional(),
  history: z.array(writeReceipt).optional(),
  movements: z.array(movementRecord).max(maxLedgerMovements),
  budgets: z.array(periodBudget).max(1200).default([]),
  carryovers: z.array(carryoverProposal).optional(),
  shoppingLists: z.array(shoppingList).max(maxShoppingLists).optional(),
  imports: z.array(importReceipt).max(1000).default([]),
};
const legacyLedger = z.strictObject({
  ...ledgerFields,
  version: z.literal(1),
  accounts: z.array(legacyAccount).max(100),
  movements: z.array(legacyMovementRecord).max(maxLedgerMovements),
  history: z.array(writeReceipt.extend({ results: z.array(legacyWriteReference) })).optional(),
});
const currentLedger = z.strictObject({
  ...ledgerFields,
  version: z.literal([1, 2, cfdi.cfdiLedgerVersion]),
  accounts: z.array(accountRecord).max(100),
  ...cfdi.cfdiLedgerFields,
  debtPlans: z.array(debtPlanRevision).optional(),
  valuations: z.array(accountValuation).optional(),
  goals: z.array(savingsGoal).optional(),
  goalContributionPlans: z.array(goalContributionPlan).optional(),
});

export const ledgerSchema = currentLedger.overwrite((ledger) => {
  const upgrade = cfdi.hasCfdiData(ledger) || hasIncompatibleImportSheets(ledger) ? cfdi.cfdiLedgerVersion : undefined;

  return { ...ledger, version: upgrade ?? (ledger.version === 1 && legacyLedger.safeParse(ledger).success ? 1 : 2) };
});
export type Ledger = z.infer<typeof ledgerSchema>;
export const emptyLedger = (): Ledger => currentLedger.parse({ version: 2, accounts: [], movements: [] });

export class LedgerUpgradeRequired extends Error {
  override message = 'ledger_upgrade_required';
}

export function parseLedger(input: unknown): Ledger {
  const version = input && typeof input === 'object' && 'version' in input ? input.version : undefined;

  if (Number.isInteger(version) && version !== 1 && version !== 2 && version !== cfdi.cfdiLedgerVersion) {
    throw new LedgerUpgradeRequired();
  }

  return ledgerSchema.parse(version === 1 ? legacyLedger.parse(input) : input);
}

export function addAccount(ledger: Ledger, id: string, input: z.infer<typeof accountInput>): Ledger {
  if (ledger.accounts.some((account) => account.id === id)) {
    throw new Error('account_duplicate');
  }

  return ledgerSchema.parse({ ...ledger, accounts: [...ledger.accounts, accountRecord.parse({ ...input, id })] });
}

export function ledgerAccount(ledger: Ledger, id: string) {
  const account = ledger.accounts.find((entry) => entry.id === id);

  if (!account) {
    throw new Error('account_missing');
  }

  return account;
}

export function ledgerMovement(ledger: Ledger, id: string) {
  const record = ledger.movements.find((entry) => entry.id === id);

  if (!record) {
    throw new Error('movement_missing');
  }

  return record;
}

export function renameAccount(ledger: Ledger, id: string, name: string): Ledger {
  const account = ledgerAccount(ledger, id);
  const updated = accountRecord.parse({ ...account, name });

  return { ...ledger, accounts: ledger.accounts.map((entry) => (entry.id === id ? updated : entry)) };
}

export function archiveAccount(ledger: Ledger, id: string, today?: string): Ledger {
  const { archivedOn = today, ...account } = ledgerAccount(ledger, id);
  const updated = { ...account, archived: true, ...(archivedOn && { archivedOn }) };

  return { ...ledger, accounts: ledger.accounts.map((entry) => (entry.id === id ? updated : entry)) };
}

export function requireActiveAccount(account: Ledger['accounts'][number], previousId?: string): void {
  if (account.archived && account.id !== previousId) {
    throw new Error('account_archived');
  }
}

export function validateMovement(ledger: Ledger, input: MovementInput, previous?: MovementInput): MovementInput {
  const movement = movementInput.parse(input);
  const source = ledgerAccount(ledger, movement.accountId);

  requireActiveAccount(source, previous?.accountId);

  if (movement.kind === 'transfer') {
    const destination = ledger.accounts.find((account) => account.id === movement.destinationId);

    if (!destination || source.id === destination.id || source.currency !== destination.currency) {
      throw new Error('transfer_invalid');
    }

    requireActiveAccount(destination, previous?.kind === 'transfer' ? previous.destinationId : undefined);

    if (movement.goalId) {
      const goal = ledger.goals?.find(({ id }) => id === movement.goalId);

      if (goal?.currency !== source.currency || ![source.id, destination.id].includes(goal.accountId)) {
        throw new Error('goal_transfer_invalid');
      }
    }
  }

  return movement;
}

function sameMovement(left: MovementInput, right: MovementInput): boolean {
  return JSON.stringify(movementInput.parse(left)) === JSON.stringify(movementInput.parse(right));
}

export function postMovement(ledger: Ledger, id: string, input: MovementInput, category?: string): Ledger {
  const record = movementRecord.parse({ id, movement: input, category });
  const existing = ledger.movements.find((entry) => entry.id === id);

  if (existing) {
    if (
      !sameMovement(existing.movement, record.movement) ||
      (record.category !== undefined && record.category !== existing.category)
    ) {
      throw new Error('movement_conflict');
    }

    return ledger;
  }

  validateMovement(ledger, record.movement);
  requireLedgerMovementCapacity(ledger);

  return ledgerSchema.parse({
    ...ledger,
    movements: [...ledger.movements, record],
  });
}

export const movementChanges = z
  .strictObject({
    amountMinor: positiveMinor.optional(),
    date: z.iso.date().optional(),
    accountId: z.uuid().optional(),
    destinationId: z.uuid().optional(),
    goalId: z.uuid().nullable().optional(),
    note: movementNote.optional(),
    category: ledgerLabel.nullable().optional(),
  })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined));

function reviseMovement(ledger: Ledger, id: string, changes: Partial<z.infer<typeof movementRecord>>): Ledger {
  const current = ledgerMovement(ledger, id);

  if (current.voided) {
    throw new Error('movement_voided');
  }

  const revision = current.revision ?? 0;
  const updated = movementRecord.parse({
    ...current,
    ...changes,
    revision: revision + 1,
    revisions: [...(current.revisions ?? []), { revision, movement: current.movement, category: current.category }],
  });

  const movements = ledger.movements.map((entry) => (entry.id === id ? updated : entry));

  return { ...ledger, ...cfdi.releaseCfdiPaymentLink(ledger, current, updated), movements };
}

export function editMovement(ledger: Ledger, id: string, input: z.infer<typeof movementChanges>): Ledger {
  const { movement, category: previousCategory } = ledgerMovement(ledger, id);
  const changes = movementChanges.parse(input);
  const { accountId, amountMinor, date, note, destinationId, goalId, category } = changes;
  const updated = {
    ...movement,
    accountId: accountId ?? movement.accountId,
    amountMinor: amountMinor ?? movement.amountMinor,
    date: date ?? movement.date,
    note: note ?? movement.note,
  };

  if (movement.kind !== 'transfer' && (destinationId !== undefined || goalId !== undefined)) {
    throw new Error('transfer_invalid');
  }

  let corrected: MovementInput = updated;

  if (updated.kind === 'transfer') {
    const { goalId: previousGoal, ...transfer } = updated;
    const goal = goalId === undefined ? previousGoal : goalId;

    corrected = { ...transfer, destinationId: destinationId ?? transfer.destinationId, ...(goal && { goalId: goal }) };
  }

  const next = validateMovement(ledger, corrected, movement);

  if (ledgerAccount(ledger, next.accountId).currency !== ledgerAccount(ledger, movement.accountId).currency) {
    throw new Error('account_currency_mismatch');
  }

  const nextCategory = category === undefined ? previousCategory : (category ?? undefined);

  return reviseMovement(ledger, id, { movement: next, category: nextCategory });
}

export function voidMovement(ledger: Ledger, id: string): Ledger {
  return reviseMovement(ledger, id, { voided: true });
}

export function categorizeMovement(ledger: Ledger, id: string, category: string | null): Ledger {
  return reviseMovement(ledger, id, { category: category ?? undefined });
}

export function markHouseholdWithdrawal(ledger: Ledger, id: string): Ledger {
  const entry = ledgerMovement(ledger, id);

  if (entry.movement.kind !== 'income' || entry.householdLink || entry.pendingHouseholdCopy) {
    throw new Error('household_withdrawal_invalid');
  }

  return reviseMovement(ledger, id, { householdLink: { kind: 'withdrawal' } });
}

export const movementFilters = z.strictObject({
  accountId: z.uuid().optional(),
  month: period.optional(),
  category: ledgerLabel.optional(),
  kind: z.enum(['income', 'expense', 'transfer']).optional(),
});

export function listMovements(ledger: Ledger, input: z.infer<typeof movementFilters> = {}) {
  const { accountId, month, category, kind } = movementFilters.parse(input);

  return ledger.movements.filter((entry) => {
    const { movement } = entry;
    const matchesAccount =
      !accountId ||
      movement.accountId === accountId ||
      (movement.kind === 'transfer' && movement.destinationId === accountId);

    return (
      matchesAccount &&
      (!month || movement.date.startsWith(month)) &&
      (!category || category === entry.category) &&
      (!kind || kind === movementKind(entry))
    );
  });
}

export function budgetKindFor(ledger: Ledger, accountId: string, category: string): BudgetPeriodKind | undefined {
  const line = ledger.budgets.find((budget) => budget.accountId === accountId && budget.category === category);

  return line && (line.periodKind ?? 'monthly');
}

export function setBudget(ledger: Ledger, input: BudgetLine): Ledger {
  const budget = periodBudget.parse(input);

  requireActiveAccount(ledgerAccount(ledger, budget.accountId));

  const { kind, start } = budgetLinePeriod(budget);
  const previousKind = budgetKindFor(ledger, budget.accountId, budget.category);

  if (previousKind && previousKind !== kind) {
    throw new Error('budget_period_conflict');
  }

  const budgets = ledger.budgets.filter(
    (line) =>
      line.accountId !== budget.accountId ||
      line.category !== budget.category ||
      budgetLinePeriod(line).start !== start,
  );

  return ledgerSchema.parse({ ...ledger, budgets: [...budgets, budget] });
}

const balance = accountRecord.omit({ openingMinor: true }).extend({ balanceMinor: total });

export const summarySchema = z.strictObject({
  month: period,
  accounts: z.array(balance).max(100),
  totals: z.array(z.strictObject({ currency, incomeMinor: total, expenseMinor: total })).max(5),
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
