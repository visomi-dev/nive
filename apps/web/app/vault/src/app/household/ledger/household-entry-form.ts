import { budgetPeriodContaining } from '@nive/finance';
import type { HouseholdChange, HouseholdContribution, HouseholdEntryKind, HouseholdExpense } from '@nive/household';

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

  if (kind === 'expense') {
    const group = String(fields.get('group') ?? '').trim();
    const account = accountLabel(fields);
    const expense = { ...common, payerId: memberId, description };

    return entry
      ? {
          kind: 'edit-expense',
          value: { ...expense, group: group || null, account, ...editedExpenseItems(entry, items) },
        }
      : {
          kind: 'add-expense',
          value: { ...expense, ...(group && { group }), ...(account && { account }), ...(items?.length && { items }) },
        };
  }

  return {
    kind: entry ? 'edit-contribution' : 'add-contribution',
    value: { ...common, memberId, note: description || undefined },
  };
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
