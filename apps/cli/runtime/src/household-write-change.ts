import { applyShoppingCategory, canonicalFinanceInput } from '@nive/finance';
import {
  createPurchaseInput,
  purchaseItemInputSchema,
  type HouseholdAccount,
  type HouseholdChange,
  type HouseholdContribution,
  type HouseholdEntryLookup,
  type HouseholdExpense,
  type HouseholdLedger,
  type HouseholdRecurringExpense,
  type HouseholdTransfer,
  type PlannedPurchase,
} from '@nive/household';

import type { HouseholdOperation } from './household-protocol';

export type Entry = HouseholdExpense | HouseholdContribution | HouseholdTransfer;

export type ResolvedChange = {
  id: string;
  reviewed: boolean;
  change?: HouseholdChange;
  before?: Entry;
  template?: HouseholdRecurringExpense;
  purchase?: PlannedPurchase;
  account?: HouseholdAccount;
  purchaseId?: string;
  templateId?: string;
};

export function requireParticipant(active: ReadonlySet<string>, id: string, previous?: string) {
  if (id !== previous && !active.has(id)) {
    throw new Error('household_participant_unavailable');
  }
}

export function resolvePurchase(
  ledger: HouseholdLedger,
  entries: HouseholdEntryLookup,
  active: ReadonlySet<string>,
  operation: Extract<HouseholdOperation, { kind: `${string}-purchase` | `${string}-purchase-item` }>,
): ResolvedChange {
  const id = operation.kind === 'create-purchase' ? operation.value.id : operation.id;
  const purchase = ledger.plannedPurchases?.find((row) => row.id === id);

  switch (operation.kind) {
    case 'create-purchase': {
      if (purchase) {
        const fields = createPurchaseInput.parse(operation.value);
        const expected = {
          ...fields,
          archived: false,
          items: fields.items.map((item) => ({ ...applyShoppingCategory(item), done: false })),
        };

        if (canonicalFinanceInput(expected) !== canonicalFinanceInput(purchase)) {
          throw new Error('household_entry_conflict');
        }

        return { id, reviewed: false };
      }

      break;
    }
    case 'repeat-purchase': {
      if (ledger.plannedPurchases?.some((row) => row.id === operation.newId)) {
        throw new Error('household_entry_conflict');
      }

      return { id: operation.newId, reviewed: true, change: operation, purchase, purchaseId: operation.newId };
    }
    case 'record-purchase': {
      const { expenseId, payerId } = operation;
      const expense = entries.expense(expenseId);

      if (purchase?.expenseId === expenseId && recordedExpenseMatches(expense, operation)) {
        return { id: expenseId, reviewed: false };
      }

      requireParticipant(active, payerId);

      return { id: expenseId, reviewed: true, change: operation, purchase, purchaseId: id };
    }
    case 'add-purchase-item':
      return resolvePurchaseItemAdd(operation, purchase);
    case 'edit-purchase-item':
      return resolvePurchaseItemEdit(operation, purchase);
    default:
      break;
  }

  return { id, reviewed: true, change: operation, purchase, purchaseId: id };
}

function resolvePurchaseItemAdd(
  { id, item: input }: Extract<HouseholdOperation, { kind: 'add-purchase-item' }>,
  purchase?: PlannedPurchase,
): ResolvedChange {
  const item = purchaseItemInputSchema.parse(input);
  const existing = purchase?.items.find((row) => row.id === item.id);
  const review = { id, reviewed: true, purchase, purchaseId: id };

  if (existing) {
    const { done: _done, ...previous } = existing;

    if (canonicalFinanceInput(previous) !== canonicalFinanceInput(applyShoppingCategory(item))) {
      throw new Error('household_purchase_item_conflict');
    }

    return review;
  }

  return { ...review, change: { kind: 'add-purchase-item', id, item } };
}

function resolvePurchaseItemEdit(
  { id, itemId, changes }: Extract<HouseholdOperation, { kind: 'edit-purchase-item' }>,
  purchase?: PlannedPurchase,
): ResolvedChange {
  if (!purchase || purchase.archived || purchase.expenseId) {
    throw new Error('household_purchase_unavailable');
  }

  const existing = purchase.items.find((row) => row.id === itemId);

  if (!existing) {
    throw new Error('household_purchase_item_unavailable');
  }

  const { done: _done, ...current } = existing;
  const { unit, unitPriceMinor, ...fields } = changes;
  const item = {
    ...current,
    ...fields,
    ...(unit !== undefined && { unit: unit ?? undefined }),
    ...(unitPriceMinor !== undefined && { unitPriceMinor: unitPriceMinor ?? undefined }),
  };

  return { id, reviewed: true, change: { kind: 'edit-purchase-item', id, item }, purchase, purchaseId: id };
}

type RecurringOperation = Extract<HouseholdOperation, { kind: `${string}-recurring` }>;

export function isRecurringOperation(operation: HouseholdOperation): operation is RecurringOperation {
  return operation.kind.endsWith('-recurring');
}

export function resolveRecurring(
  ledger: HouseholdLedger,
  entries: HouseholdEntryLookup,
  active: ReadonlySet<string>,
  operation: RecurringOperation,
): ResolvedChange {
  if (operation.kind === 'post-recurring') {
    return resolveRecurringPost(ledger, entries, operation);
  }

  const id = operation.kind === 'add-recurring' ? operation.value.id : operation.id;
  const template = ledger.recurring?.find((row) => row.id === id);
  const review = { id, template, templateId: id, reviewed: true };

  if (operation.kind === 'add-recurring') {
    if (template) {
      const { active: _active, ...value } = template;

      if (canonicalFinanceInput(value) !== canonicalFinanceInput(operation.value)) {
        throw new Error('household_recurring_id_conflict');
      }

      return review;
    }

    requireParticipant(active, operation.value.payerId);

    return { ...review, change: operation };
  }

  if (!template) {
    throw new Error('household_entry_unavailable');
  }

  if (operation.kind === 'edit-recurring') {
    const { active: _active, ...current } = template;
    const value = { ...current, ...operation.changes };

    requireParticipant(active, value.payerId, current.payerId);

    return { ...review, change: { kind: 'edit-recurring', value } };
  }

  return { ...review, change: operation };
}

function recordedExpenseMatches(
  expense: HouseholdExpense | undefined,
  {
    amountMinor,
    payerId,
    date,
    account,
    accountId,
  }: Pick<HouseholdExpense, 'amountMinor' | 'payerId' | 'date' | 'account' | 'accountId'>,
) {
  return (
    expense &&
    !expense.voided &&
    expense.amountMinor === amountMinor &&
    expense.payerId === payerId &&
    expense.date === date &&
    expense.account === account &&
    expense.accountId === accountId
  );
}

function resolveRecurringPost(
  ledger: HouseholdLedger,
  entries: HouseholdEntryLookup,
  operation: Extract<HouseholdOperation, { kind: 'post-recurring' }>,
): ResolvedChange {
  const previous = entries.expense(operation.expenseId);

  if (previous) {
    throw new Error(
      previous.recurringId === operation.recurringId ? 'household_recurring_posted' : 'household_entry_conflict',
    );
  }

  const template = ledger.recurring?.find(({ id }) => id === operation.recurringId);

  return { id: operation.expenseId, template, change: operation, reviewed: true };
}
