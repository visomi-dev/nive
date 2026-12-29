import { historyMonths, InvalidFinanceInput, itemJson } from './finance-errors';

export function transactionReadQuery(command: string, option: (key: string) => string | undefined) {
  switch (command) {
    case 'tx history':
      return { query: 'item-history', name: option('name'), months: historyMonths(option('months')) };
    case 'tx list':
      return {
        query: 'transactions',
        filters: {
          accountId: option('account'),
          month: option('month'),
          category: option('category'),
          kind: option('kind'),
        },
      };
    default:
      return undefined;
  }
}

export function transactionWriteOperation(
  command: string,
  option: (key: string) => string | undefined,
  values: Record<string, unknown>,
) {
  const accountId = option('account');
  const movementId = option('id');
  const date = option('date');
  const amountMinor = option('amount-minor');
  const destinationId = option('destination');
  const goalId = option('goal');
  const category = option('category');
  const note = option('note');
  const items = itemJson(option('items'));

  switch (command) {
    case 'tx add':
      return {
        kind: 'add_transaction',
        category,
        movement: {
          kind: option('kind'),
          accountId,
          amountMinor,
          date,
          note: note ?? '',
          ...(items !== undefined && { items }),
          ...(destinationId !== undefined && { destinationId }),
          ...(goalId !== undefined && { goalId }),
        },
      };
    case 'tx edit':
      if (values['clear-goal'] && goalId !== undefined) {
        throw new InvalidFinanceInput('goal');
      }

      return {
        kind: 'edit_transaction',
        movementId,
        changes: {
          accountId,
          amountMinor,
          date,
          destinationId,
          goalId: values['clear-goal'] ? null : goalId,
          note,
          items,
        },
      };
    case 'tx void':
      return { kind: 'void_transaction', movementId };
    case 'tx categorize':
      if (values['clear'] && category !== undefined) {
        throw new InvalidFinanceInput('category');
      }

      return { kind: 'categorize_transaction', movementId, category: values['clear'] ? null : category };
    default:
      throw new InvalidFinanceInput('command');
  }
}
