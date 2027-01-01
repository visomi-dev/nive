import { z } from 'zod';

import { type accountInput, accountRecord, currency, ledgerLabel, positiveMinor, signedTotalMinor } from './accounts';
import {
  budgetLinePeriod,
  budgetPeriodKind,
  budgetPeriodSchema,
  validBudgetPeriod,
  type BudgetPeriodKind,
} from './budget-period';
import * as cfdi from './cfdi-evidence';
import { debtPlanRevision } from './debt-plan-schema';
import {
  categorizedExpenseItems,
  expenseItemsFit,
  expenseItemsTotalError,
  requireExpenseItemsFit,
} from './expense-items';
import {
  householdCopySchema,
  householdLinkSchema,
  movementKind,
  movementReportKind,
  movementReportKindSchema,
} from './household-movements';
import { importReceipt, movementImportSource } from './import-evidence';
import { maxLedgerMovements, requireLedgerMovementCapacity } from './ledger-capacity';
import { accountValuation, goalContributionPlan, savingsGoal, savingsWriteReferences } from './savings-goal-schema';
import { merchantIssuer, merchantRequestsField, merchantsField } from './merchants';
import {
  correctedMovementMerchant,
  hasPersonalMerchantData,
  merchantReferencesValid,
  requireActiveMovementMerchant,
} from './personal-merchant-fields';
import { storedShoppingCategory } from './shopping-categories';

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
  defaultCurrency,
  distinctLedgerLabel,
  formatMoney,
  isSavingsDestination,
  ledgerLabel,
  parseMoney,
  positiveMinor,
  signedMinor,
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

const incomeInput = z.strictObject({ ...movementFields, kind: z.literal('income') });
const expenseInput = z
  .strictObject({
    ...movementFields,
    kind: z.literal('expense'),
    items: categorizedExpenseItems.optional(),
    merchantId: z.uuid().optional(),
  })
  .refine(expenseItemsFit, { path: ['items'], message: expenseItemsTotalError });
const legacyTransfer = z.strictObject({ ...movementFields, kind: z.literal('transfer'), destinationId: z.uuid() });

export const movementInput = z.discriminatedUnion('kind', [
  incomeInput,
  expenseInput,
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
  merchantIssuer: merchantIssuer.optional(),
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

const budgetAmounts = z.strictObject({
  accountId: z.uuid(),
  accountName: ledgerLabel,
  currency,
  category: ledgerLabel,
  plannedMinor: signedTotalMinor,
  spentMinor: signedTotalMinor,
  carryoverMinor: signedTotalMinor,
  availableMinor: signedTotalMinor,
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
  category: storedShoppingCategory.optional(),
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

export const personalMerchantVersion = 6;

const currentLedger = z.strictObject({
  ...ledgerFields,
  version: z.literal([2, cfdi.cfdiLedgerVersion, personalMerchantVersion]),
  accounts: z.array(accountRecord).max(100),
  ...cfdi.cfdiLedgerFields,
  debtPlans: z.array(debtPlanRevision).optional(),
  valuations: z.array(accountValuation).optional(),
  goals: z.array(savingsGoal).optional(),
  goalContributionPlans: z.array(goalContributionPlan).optional(),
  merchants: merchantsField,
  merchantRequests: merchantRequestsField,
});

export const personalLedgerFields = currentLedger.omit({ version: true, movements: true, imports: true });

export const ledgerSchema = currentLedger.refine(merchantReferencesValid).overwrite((ledger) => {
  const version = cfdi.hasCfdiData(ledger) ? cfdi.cfdiLedgerVersion : 2;

  return { ...ledger, version: hasPersonalMerchantData(ledger) ? personalMerchantVersion : version };
});
export type Ledger = z.infer<typeof currentLedger>;
export const emptyLedger = (): Ledger => currentLedger.parse({ version: 2, accounts: [], movements: [] });

export class LedgerUpgradeRequired extends Error {
  override message = 'ledger_upgrade_required';
}

export function parseLedger(input: unknown): Ledger {
  const version = input && typeof input === 'object' && 'version' in input ? input.version : undefined;

  if (
    Number.isInteger(version) &&
    version !== 2 &&
    version !== cfdi.cfdiLedgerVersion &&
    version !== personalMerchantVersion
  ) {
    throw new LedgerUpgradeRequired();
  }

  return ledgerSchema.parse(input);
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

export function setAccountBalance(ledger: Ledger, id: string, balanceMinor: string, today: string): Ledger {
  const account = ledgerAccount(ledger, id);

  requireActiveAccount(account);

  if (account.profile?.kind === 'debt') {
    throw new Error('account_debt');
  }

  const entered = BigInt(signedTotalMinor.parse(balanceMinor));
  const current = accountAmounts(ledger, today).get(id)!;
  const openingMinor = (entered - (current - BigInt(account.openingMinor))).toString();

  if (openingMinor === account.openingMinor) {
    return ledger;
  }

  const updated = accountRecord.parse({ ...account, openingMinor });

  return { ...ledger, accounts: ledger.accounts.map((entry) => (entry.id === id ? updated : entry)) };
}

export function accountAmounts(ledger: Ledger, asOf?: string): ReadonlyMap<string, bigint> {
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

  return amounts;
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

  requireActiveMovementMerchant(ledger, movement, previous);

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
  if (input.kind === 'expense') {
    requireExpenseItemsFit(input);
  }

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
    items: categorizedExpenseItems.nullable().optional(),
    merchantId: z.uuid().nullable().optional(),
  })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined));

export function reviseMovement(ledger: Ledger, id: string, changes: Partial<z.infer<typeof movementRecord>>): Ledger {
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

function correctedMovement(
  entry: z.infer<typeof movementRecord>,
  { accountId, amountMinor, date, note, destinationId, goalId }: z.infer<typeof movementChanges>,
): MovementInput {
  const { movement } = entry;
  const updated = {
    ...movement,
    accountId: accountId ?? movement.accountId,
    amountMinor: amountMinor ?? movement.amountMinor,
    date: date ?? movement.date,
    note: note ?? movement.note,
  };

  if (updated.kind !== 'transfer') {
    if (destinationId !== undefined || goalId !== undefined) {
      throw new Error('transfer_invalid');
    }

    return updated;
  }

  const { goalId: previousGoal, ...transfer } = updated;
  const goal = goalId === undefined ? previousGoal : goalId;

  return { ...transfer, destinationId: destinationId ?? transfer.destinationId, ...(goal && { goalId: goal }) };
}

function correctedItems(
  entry: z.infer<typeof movementRecord>,
  movement: MovementInput,
  items: z.infer<typeof movementChanges>['items'],
): MovementInput {
  if (items !== undefined) {
    if (
      movement.kind !== 'expense' ||
      movementKind(entry) !== 'expense' ||
      entry.pendingHouseholdCopy?.kind === 'contribution'
    ) {
      throw new Error('expense_items_kind');
    }

    // Keep an explicit empty list when someone clears the breakdown.
    const updated = { ...movement, items: items ?? [] };

    requireExpenseItemsFit(updated);

    return updated;
  }

  if (movement.kind === 'expense') {
    requireExpenseItemsFit(movement);
  }

  return movement;
}

export function editMovement(ledger: Ledger, id: string, input: z.infer<typeof movementChanges>): Ledger {
  const entry = ledgerMovement(ledger, id);
  const { movement, category: previousCategory } = entry;
  const changes = movementChanges.parse(input);
  const { category, items } = changes;
  const corrected = correctedItems(entry, correctedMovement(entry, changes), items);
  const next = validateMovement(ledger, correctedMovementMerchant(corrected, entry, changes.merchantId), movement);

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
  kind: movementReportKindSchema.optional(),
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
      (!kind || kind === movementReportKind(entry))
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
