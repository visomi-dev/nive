import { InvalidFinanceInput } from './finance-errors';

export function accountWriteOperation(command: string, option: (key: string) => string | undefined) {
  const accountId = option('account');

  switch (command) {
    case 'accounts add':
      return {
        kind: 'add_account',
        account: { name: option('name'), currency: option('currency'), openingMinor: option('opening-minor') ?? '0' },
      };
    case 'accounts rename':
      return { kind: 'rename_account', accountId, name: option('name') };
    case 'accounts archive':
      return { kind: 'archive_account', accountId };
    case 'accounts set-balance':
      return { kind: 'set_account_balance', accountId, balanceMinor: option('balance-minor') };
    case 'accounts set-profile':
      return { kind: 'set_account_profile', accountId, profile: profileJson(option('profile')) };
    case 'accounts record-valuation':
      return {
        kind: 'record_valuation',
        valuation: { accountId, date: option('date'), valueMinor: option('value-minor') },
      };
    case 'accounts add-goal':
      return {
        kind: 'add_goal',
        goal: {
          accountId,
          name: option('name'),
          currency: option('currency'),
          targetMinor: option('target-minor'),
          targetDate: option('target-date'),
          startDate: option('start-date'),
        },
      };
    default:
      throw new InvalidFinanceInput('command');
  }
}

function profileJson(value: string | undefined): unknown {
  try {
    return JSON.parse(value ?? '');
  } catch {
    throw new InvalidFinanceInput('profile');
  }
}
