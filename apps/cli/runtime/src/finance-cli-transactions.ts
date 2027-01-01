import { comparisonRulesJson, financeInput, historyMonths, InvalidFinanceInput, itemJson } from './finance-errors';
import { financeQuery } from './finance-protocol';
import { householdShareInput, type HouseholdShareInput } from './household-protocol';
import { requireTerminal, reviewHouseholdInTerminal, reviewTerminal } from './terminal';
import { reportCliBatchNotice } from './vault-cli';
import { callVault } from './vault-socket';

function transactionReadQuery(command: string, option: (key: string) => string | undefined) {
  switch (command) {
    case 'tx history':
      return { query: 'item-history', name: option('name'), months: historyMonths(option('months')) };
    case 'tx source':
      return { query: 'transaction-source', movementId: option('id') };
    case 'tx revisions':
      return { query: 'transaction-history', movementId: option('id') };
    case 'tx compare':
      return { query: 'shopping-comparison', movementId: option('id'), rules: comparisonRulesJson(option('rules')) };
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
    case 'to-pay':
      return { query: 'to-pay', date: option('date') };
    default:
      return undefined;
  }
}

export function parseTransactionArgs(
  command: string,
  option: (key: string) => string | undefined,
  values: Record<string, unknown>,
) {
  if (command === 'tx share') {
    return {
      share: financeInput(householdShareInput, {
        movementIds: values['id'],
        scopeId: option('scope'),
        kind: option('kind'),
        account: option('account-label'),
        accountId: option('receiving-account'),
        merchant: copyMerchant(option('merchant'), option('new-merchant')),
      }),
    };
  }

  const read = transactionReadQuery(command, option);

  return read && { read: financeInput(financeQuery, read) };
}

function copyMerchant(merchantId?: string, name?: string) {
  if (merchantId && name) {
    throw new InvalidFinanceInput('merchant');
  }

  if (merchantId) {
    return { merchantId };
  }

  return name ? { name } : undefined;
}

const editedMerchantId = (merchantId: string | undefined) => (merchantId === 'none' ? null : merchantId);

const transactionMerchantField = (merchantId: string | undefined) => (merchantId === undefined ? {} : { merchantId });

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
  const merchantId = option('merchant');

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
          ...transactionMerchantField(merchantId),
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
          merchantId: editedMerchantId(merchantId),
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

export function runShareCommand(directory: string, share: HouseholdShareInput, json: boolean, signal: AbortSignal) {
  const output = json ? process.stderr : process.stdout;

  return callVault(
    directory,
    { kind: 'share-household', share },
    signal,
    (notice, lifetime) => {
      if (!('approvalDigest' in notice) || !notice.householdReview?.personal) {
        throw new Error('plan_changed');
      }

      requireTerminal(output);

      return reviewHouseholdInTerminal(notice.householdReview, notice.approvalDigest, reviewTerminal(lifetime, output));
    },
    reportCliBatchNotice(json),
  );
}
