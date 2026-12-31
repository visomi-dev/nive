import { localCalendarDate } from '@nive/finance';

import { financeInput, InvalidFinanceInput } from './finance-errors';
import { readHouseholdCommand, writeHouseholdCommand } from './household-protocol';

type Option = (key: string) => string | undefined;

export function householdWrite(operations: unknown) {
  return financeInput(writeHouseholdCommand, { kind: 'household-write', operations });
}

export function clearable(value: string | undefined) {
  return value === '' ? null : value;
}

function provided(values: Record<string, string | number | null | undefined>) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

export function accountCommand(name: string, option: Option) {
  const id = option('id');
  const values = provided({
    name: option('name'),
    openingMinor: option('opening-minor'),
    openingDate: option('opening-date'),
  });

  switch (name) {
    case 'accounts':
      return financeInput(readHouseholdCommand, { kind: 'household-read', read: { query: 'accounts' } });
    case 'accounts add':
      return householdWrite([{ kind: 'add-account', value: { id, ...values } }]);
    case 'accounts edit':
      return householdWrite([{ kind: 'edit-account', id, changes: values }]);
    case 'accounts archive':
      return householdWrite([{ kind: 'archive-account', id }]);
    default:
      throw new InvalidFinanceInput('command');
  }
}

export function purchaseItemCommand(action: string, option: Option) {
  const id = option('id');
  const itemId = option('item-id');
  const name = option('name');
  const quantity = option('quantity');
  const unit = clearable(option('unit'));
  const unitPriceMinor = clearable(option('unit-price-minor'));
  const category = option('category');

  switch (action) {
    case 'archive':
    case 'restore':
      return householdWrite([{ kind: 'archive-purchase', id, archived: action === 'archive' }]);
    case 'item-add':
      return householdWrite([
        {
          kind: 'add-purchase-item',
          id,
          item: {
            id: itemId,
            name,
            quantity,
            unit: unit ?? undefined,
            unitPriceMinor: unitPriceMinor ?? undefined,
            category,
          },
        },
      ]);
    case 'item-edit':
      return householdWrite([
        {
          kind: 'edit-purchase-item',
          id,
          itemId,
          changes: provided({ name, quantity, unit, unitPriceMinor, category }),
        },
      ]);
    case 'item-remove':
      return householdWrite([{ kind: 'remove-purchase-item', id, itemId }]);
    case 'item-tick':
    case 'item-untick':
      return householdWrite([{ kind: 'tick-purchase-item', id, itemId, done: action === 'item-tick' }]);
    default:
      throw new InvalidFinanceInput('command');
  }
}

export function recurringCommand(action: string, option: Option, newId: () => string) {
  const id = option('id');
  const month = option('month');
  const day = option('day-of-month');

  if (day !== undefined && !/^\d{1,2}$/.test(day)) {
    throw new InvalidFinanceInput('day-of-month');
  }

  const fields = provided({
    description: option('description'),
    payerId: option('payer'),
    amountMinor: option('amount-minor'),
    dayOfMonth: day === undefined ? undefined : Number(day),
  });
  const accountId = clearable(option('account-id'));

  switch (action) {
    case 'list':
      return financeInput(readHouseholdCommand, { kind: 'household-read', read: { query: 'recurring-list' } });
    case 'due':
      return financeInput(readHouseholdCommand, { kind: 'household-read', read: { query: 'recurring-due', month } });
    case 'record':
      return householdWrite([
        {
          kind: 'post-recurring',
          recurringId: id,
          expenseId: option('expense-id') ?? newId(),
          month: month ?? localCalendarDate().slice(0, 7),
        },
      ]);
    case 'add':
      return householdWrite([{ kind: 'add-recurring', value: { id, ...fields, accountId: accountId ?? undefined } }]);
    case 'edit':
      return householdWrite([{ kind: 'edit-recurring', id, changes: provided({ ...fields, accountId }) }]);
    case 'pause':
      return householdWrite([{ kind: 'pause-recurring', id }]);
    case 'resume':
      return householdWrite([{ kind: 'resume-recurring', id }]);
    default:
      throw new InvalidFinanceInput('command');
  }
}
