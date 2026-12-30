import { budgetPeriodContaining, parseMoney, type Currency } from '@nive/finance';
import type {
  HouseholdChange,
  HouseholdContribution,
  HouseholdEntryKind,
  HouseholdExpense,
  HouseholdLedger,
  HouseholdRecurringExpense,
} from '@nive/household';

import type { Entry } from './household-ledger-display';

export function householdEntryAmount(fields: FormData, currency: Currency): string {
  return parseMoney(
    String(fields.get('amount') ?? '')
      .trim()
      .replace(',', '.'),
    currency,
  );
}

export function householdEntryChange(
  { kind, entry }: { kind: HouseholdEntryKind; entry?: HouseholdExpense | HouseholdContribution },
  fields: FormData,
  id: string,
  amountMinor: string,
  items?: HouseholdExpense['items'],
): HouseholdChange {
  const memberId = String(fields.get('member') ?? '');
  const description = String(fields.get('description') ?? '').trim();
  const common = { id, date: String(fields.get('date') ?? ''), amountMinor };
  const accountId = householdEntryAccount(fields);

  if (kind === 'expense') {
    return householdExpenseChange({ ...common, payerId: memberId, description }, fields, entry, items);
  }

  const contribution = { ...common, memberId, note: description || undefined };

  return entry
    ? { kind: 'edit-contribution', value: { ...contribution, ...(accountId !== undefined && { accountId }) } }
    : { kind: 'add-contribution', value: { ...contribution, ...(accountId && { accountId }) } };
}

function householdExpenseChange(
  expense: Pick<HouseholdExpense, 'id' | 'date' | 'amountMinor' | 'description' | 'payerId'>,
  fields: FormData,
  entry?: Entry,
  items?: HouseholdExpense['items'],
): HouseholdChange {
  const accountId = householdEntryAccount(fields);
  const group = String(fields.get('group') ?? '').trim();
  const account = accountLabel(fields);

  return entry
    ? {
        kind: 'edit-expense',
        value: {
          ...expense,
          group: group || null,
          account,
          ...(accountId !== undefined && { accountId }),
          ...editedExpenseItems(entry, items),
        },
      }
    : {
        kind: 'add-expense',
        value: {
          ...expense,
          ...(group && { group }),
          ...(account && { account }),
          ...(accountId && { accountId }),
          ...(items?.length && { items }),
        },
      };
}

export function householdEntryAccount(fields: FormData): string | null | undefined {
  const value = fields.get('accountId');

  return value === null ? undefined : String(value) || null;
}

// An absent field leaves the saved label alone. An empty one clears it.
function accountLabel(fields: FormData): string | null | undefined {
  const value = fields.get('account');

  return value === null ? undefined : String(value).trim() || null;
}

function editedExpenseItems(entry: HouseholdExpense | HouseholdContribution, items: HouseholdExpense['items']) {
  if (items?.length === 0 && householdExpenseItemsFor(entry)?.length) {
    return { items: null };
  }

  return items ? { items } : {};
}

export function householdEntryValidationError(error: unknown): string | undefined {
  switch (error instanceof Error ? error.message : '') {
    case 'household_account_before_opening':
      return $localize`:@@householdAccountBeforeOpening:Choose a date on or after the account’s opening date.`;
    case 'household_account_recurring':
      return $localize`:@@householdAccountRecurring:Pause or change the recurring expenses that use this account first.`;
    case 'household_account_duplicate':
      return $localize`:@@householdAccountDuplicate:Choose a different account name.`;
    case 'household_account_limit':
      return $localize`:@@householdAccountLimit:Your Household can keep up to 20 accounts.`;
    case 'household_account_invalid':
      return $localize`:@@householdAccountInvalidDetails:Check the name, amount and opening date.`;
    case 'household_account_unavailable':
      return $localize`:@@householdAccountChooseAvailable:Choose an available Household account.`;
    case 'household_transfer_same_account':
      return $localize`:@@householdTransferDifferent:Choose two different accounts.`;
    case 'household_accounts_disabled':
      return $localize`:@@householdAccountsDisabled:You can’t add an account yet.`;
    case 'amount_invalid':
      return $localize`:@@householdAccountAmountInvalid:Enter a valid amount.`;
    case 'household_capacity_full':
      return $localize`:@@householdAccountCapacity:Your Household has reached its transaction limit.`;
    case 'household_recurring_posted':
      return $localize`:@@householdRecurringAlreadyPosted:This expense has already been recorded for this month.`;
    case 'household_recurring_month':
      return $localize`:@@householdRecurringMonth:Choose a date in the original month for this recurring expense.`;
    case 'expense_items_total':
      return $localize`:@@householdExpenseItemsTotal:Enter an amount that covers the items.`;
    default:
      return undefined;
  }
}

export function householdExpenseItemsFor(entry: HouseholdExpense | HouseholdContribution | undefined) {
  return entry && 'items' in entry ? entry.items : undefined;
}

export function householdEntryDateRange(entry?: HouseholdExpense | HouseholdContribution) {
  if (!entry || !('recurringId' in entry) || !entry.recurringId) {
    return null;
  }

  const { start, end } = budgetPeriodContaining('monthly', entry.date);

  return { min: start, max: end };
}

export type RecurringEdit = { kind: 'recurring'; entry?: HouseholdRecurringExpense; id?: string };
export type EntrySnapshot = { kind: HouseholdEntryKind; entry?: Entry } | RecurringEdit;

export function householdRecurringChange(fields: FormData, edit: RecurringEdit, amountMinor: string): HouseholdChange {
  const accountId = householdEntryAccount(fields);
  const value = {
    id: edit.id ?? edit.entry?.id ?? crypto.randomUUID(),
    description: String(fields.get('description') ?? '').trim(),
    payerId: String(fields.get('member') ?? ''),
    amountMinor,
    dayOfMonth: Number(fields.get('day')),
  };

  return edit.entry
    ? { kind: 'edit-recurring', value: { ...value, ...(accountId !== undefined && { accountId }) } }
    : { kind: 'add-recurring', value: { ...value, ...(accountId && { accountId }) } };
}

export function householdEntryMatches(ledger: HouseholdLedger, original?: EntrySnapshot): boolean {
  const entry = original?.entry;

  if (!original || !entry) {
    return true;
  }

  let entries: (Entry | HouseholdRecurringExpense)[] | undefined;

  if (original.kind === 'recurring') {
    entries = ledger.recurring;
  } else {
    entries = original.kind === 'expense' ? ledger.expenses : ledger.contributions;
  }

  const current = entries?.find(({ id }) => id === entry.id);

  return JSON.stringify(current) === JSON.stringify(entry);
}

export function existingHouseholdAddition(ledger: HouseholdLedger, operation: HouseholdChange) {
  switch (operation.kind) {
    case 'add-expense':
      return ledger.expenses.find(({ id }) => id === operation.value.id);
    case 'add-contribution':
      return ledger.contributions.find(({ id }) => id === operation.value.id);
    case 'add-recurring':
      return ledger.recurring?.find(({ id }) => id === operation.value.id);
    default:
      return undefined;
  }
}
