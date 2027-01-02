import { parseArgs } from 'node:util';

import { changePlanSchema, period, type ChangePlan } from '@nive/finance';
import { z } from 'zod';

import { accountWriteOperation } from './finance-cli-accounts';
import { reportSelection } from './finance-cli-reports';
import { parseTransactionArgs, transactionWriteOperation } from './finance-cli-transactions';
import { financeInput, InvalidFinanceInput, stringOption } from './finance-errors';
import { financeQuery, writeFinanceCommand, type FinanceQuery } from './finance-protocol';
import type { HouseholdShareInput } from './household-protocol';
import { shoppingWriteOperation } from './shopping-cli';

const commands = {
  'accounts list': ['as-of'],
  'accounts add': ['name', 'currency', 'opening-minor'],
  'accounts rename': ['account', 'name'],
  'accounts archive': ['account', 'plan-out'],
  'accounts set-balance': ['account', 'balance-minor', 'plan-out'],
  'accounts set-profile': ['account', 'profile', 'plan-out'],
  'accounts record-valuation': ['account', 'date', 'value-minor', 'plan-out'],
  'accounts add-goal': ['account', 'name', 'currency', 'target-minor', 'target-date', 'start-date', 'plan-out'],
  'debt list': ['currency', 'as-of'],
  'debt propose': ['currency', 'monthly-cap-minor', 'strategy', 'start-month', 'plan-out'],
  'debt cancel': ['currency', 'start-month', 'plan-out'],
  'goals list': ['currency', 'as-of'],
  'goals propose': ['currency', 'start-month', 'monthly-floor-minor', 'plan-out'],
  'tx history': ['name', 'months'],
  'tx source': ['id'],
  'tx revisions': ['id'],
  'tx compare': ['id', 'rules'],
  'tx list': ['account', 'month', 'category', 'kind'],
  'tx add': ['account', 'amount-minor', 'date', 'kind', 'destination', 'goal', 'note', 'category', 'items', 'merchant'],
  'tx edit': [
    'id',
    'account',
    'amount-minor',
    'date',
    'destination',
    'goal',
    'clear-goal',
    'merchant',
    'note',
    'items',
    'plan-out',
  ],
  'tx void': ['id', 'plan-out'],
  'tx share': ['id', 'scope', 'kind', 'account-label', 'receiving-account', 'merchant', 'new-merchant'],
  'tx mark-household-withdrawal': ['id', 'plan-out'],
  'tx categorize': ['id', 'category', 'clear'],
  'budget list': ['month', 'period-kind', 'date'],
  'budget set': [
    'account',
    'month',
    'period-kind',
    'period-start',
    'category',
    'limit-minor',
    'basis-month',
    'plan-out',
  ],
  'budget carryover': ['plan-out'],
  'shopping list': ['prefix'],
  'shopping create': ['name', 'account', 'category', 'plan-out'],
  'shopping edit': ['id', 'action', 'item', 'name', 'estimate-minor', 'category', 'plan-out'],
  'shopping purchase': ['id', 'item', 'amount-minor', 'date', 'note', 'plan-out'],
  summary: ['month', 'today'],
  spending: ['month', 'currency'],
  months: [],
  'to-pay': ['date'],
  apply: ['plan'],
  import: ['batch', 'plan-out', 'payments-in-current-balance'],
} as const;
const knownOptions = new Set<string>([...Object.values(commands).flat(), 'request-id', 'json']);

export const financeCommands = new Set([
  'accounts',
  'debt',
  'goals',
  'tx',
  'budget',
  'shopping',
  'summary',
  'spending',
  'months',
  'to-pay',
  'import',
  'apply',
]);
export const financeUsage =
  'Use nive accounts [list|add|rename|archive|set-balance|set-profile|record-valuation|add-goal], debt [list|propose|cancel], goals [list|propose], tx [list|add|edit|void|categorize|history], budget [list|set|carryover], shopping [list|create|edit|purchase], summary [--month YYYY-MM | --today], import --batch <file.json> [--payments-in-current-balance], or apply --plan <file.json>.\n' +
  'Use nive accounts set-balance --account <id> --balance-minor=<signed minor units> to set today’s balance.\n' +
  'Use nive accounts set-profile --account <id> --profile <JSON> to set the full profile. Use null for an everyday account.\n' +
  'Use nive spending [--month YYYY-MM] [--currency CODE] to compare spending, or nive months to list months with activity.\n' +
  'Use nive tx source --id <movement-id> for import sources, tx revisions --id <movement-id> for revisions, or tx compare --id <movement-id> [--rules <JSON>] to compare a purchase.\n' +
  'Use nive tx share --id <movement-id> [--id <movement-id>] --kind expense|contribution [--scope <id>] [--account-label <label> | --receiving-account <id>] to share Personal expenses.\n' +
  'Use nive tx mark-household-withdrawal --id <movement-id> to mark Personal income.\n' +
  'Use nive to-pay [--date YYYY-MM-DD] to see pending Personal payments for this half-month and the next.';

function parseOptions(args: string[], allowed: string[], multiple: string[]) {
  const options: Record<string, { type: 'boolean' | 'string'; multiple?: boolean }> = {};

  for (const key of allowed) {
    if (
      key === 'json' ||
      key === 'clear' ||
      key === 'clear-goal' ||
      key === 'today' ||
      key === 'payments-in-current-balance'
    ) {
      options[key] = { type: 'boolean' };
    } else {
      options[key] = { type: 'string', multiple: multiple.includes(key) };
    }
  }

  try {
    return parseArgs({ args, options }).values;
  } catch (error) {
    const field = error instanceof Error ? /--([a-z][a-z-]*)/.exec(error.message)?.[1] : undefined;

    throw new InvalidFinanceInput(field && knownOptions.has(field) ? field : 'arguments');
  }
}

type Options = ReturnType<typeof parseOptions>;
type StringOption = (key: string) => string | undefined;
export type ParsedCommand =
  | { json: boolean; read: FinanceQuery; planOut?: string }
  | { json: boolean; path: string }
  | { json: boolean; batchPath: string; paymentsInCurrentBalance?: true; planOut?: string }
  | { json: boolean; share: HouseholdShareInput }
  | { json: boolean; plan: ChangePlan; planOut?: string };

function commandOptions(args: string[]) {
  const [group, next, ...rest] = args;
  const hasAction = ['accounts', 'debt', 'goals', 'tx', 'budget', 'shopping'].includes(group);
  const action = hasAction && next && !next.startsWith('-') ? next : undefined;
  const command = hasAction ? `${group} ${action ?? 'list'}` : group;

  if (!Object.hasOwn(commands, command)) {
    throw new InvalidFinanceInput('command');
  }

  const fields = commands[command as keyof typeof commands];
  const write = ![
    'accounts list',
    'debt list',
    'debt propose',
    'debt cancel',
    'goals list',
    'goals propose',
    'tx list',
    'tx history',
    'tx source',
    'tx revisions',
    'tx share',
    'budget list',
    'budget carryover',
    'shopping list',
    'summary',
    'spending',
    'months',
    'to-pay',
    'apply',
    'import',
  ].includes(command);
  const allowed = [...fields, 'json', ...(write ? ['request-id'] : [])];
  const multiple = command === 'budget set' ? ['month', 'basis-month'] : [];

  if (command === 'shopping purchase') {
    multiple.push('item');
  } else if (command === 'tx share') {
    multiple.push('id');
  }

  const values = parseOptions(action ? rest : args.slice(1), allowed, multiple);

  return { command, values };
}

export function parseFinanceArgs(args: string[], newId = () => crypto.randomUUID()): ParsedCommand {
  const { command, values } = commandOptions(args);
  const option = stringOption(values);
  const month = option('month');
  const json = values['json'] === true;
  const read = (value: unknown) => ({ json, read: financeInput(financeQuery, value) });

  const transaction = parseTransactionArgs(command, option, values);

  if (transaction) {
    return { json, ...transaction };
  }

  switch (command) {
    case 'accounts list':
      return read({ query: 'accounts', asOf: option('as-of') });
    case 'debt list':
      return read({ query: 'debts', currency: option('currency'), asOf: option('as-of') });
    case 'debt propose':
      return {
        ...read({
          query: 'debt-plan',
          currency: option('currency'),
          monthlyCapMinor: option('monthly-cap-minor'),
          strategy: option('strategy'),
          startMonth: option('start-month'),
        }),
        planOut: option('plan-out'),
      };
    case 'debt cancel':
      return {
        ...read({ query: 'debt-plan-cancellation', currency: option('currency'), startMonth: option('start-month') }),
        planOut: option('plan-out'),
      };
    case 'goals list':
      return read({ query: 'goals', currency: option('currency'), asOf: option('as-of') });
    case 'goals propose':
      return {
        ...read({
          query: 'goal-contributions',
          currency: option('currency'),
          startMonth: option('start-month'),
          monthlyFloorMinor: option('monthly-floor-minor'),
        }),
        planOut: option('plan-out'),
      };
    case 'budget list':
      return read({ query: 'budgets', month, periodKind: option('period-kind'), date: option('date') });
    case 'budget carryover':
      return { ...read({ query: 'carryovers' }), planOut: option('plan-out') };
    case 'shopping list':
      return read({ query: 'shopping', prefix: option('prefix') });
    case 'apply': {
      const { plan } = financeInput(z.object({ plan: z.string().min(1) }), { plan: option('plan') });

      return { json, path: plan };
    }
    case 'import':
      return { json, ...parseImportArgs(option, values['payments-in-current-balance'] === true) };
    default: {
      const report = reportSelection(command, option, values['today'] === true);

      return report
        ? read(report)
        : { json, planOut: option('plan-out'), plan: parseWritePlan(command, option, values, newId) };
    }
  }
}

function parseImportArgs(option: StringOption, paymentsInCurrentBalance: boolean) {
  const { batch } = financeInput(z.object({ batch: z.string().min(1) }), { batch: option('batch') });

  return {
    batchPath: batch,
    ...(paymentsInCurrentBalance && { paymentsInCurrentBalance: true as const }),
    planOut: option('plan-out'),
  };
}

function parseWritePlan(command: string, option: StringOption, values: Options, newId: () => string): ChangePlan {
  const requestId = option('request-id') ?? newId();

  if (command === 'budget set') {
    return budgetPlan(option, values, requestId);
  }

  const operation = writeOperation(command, option, values);
  const checked = financeInput(writeFinanceCommand, { kind: 'finance-write', requestId, operation });

  return { requestId, operations: [checked.operation] };
}

function writeOperation(command: string, option: StringOption, values: Options) {
  if (command === 'tx mark-household-withdrawal') {
    return { kind: 'mark_household_withdrawal', movementId: option('id') };
  }

  if (command.startsWith('accounts ')) {
    return accountWriteOperation(command, option);
  }

  return command.startsWith('tx ')
    ? transactionWriteOperation(command, option, values)
    : shoppingWriteOperation(command, option, values['item']);
}

function budgetPlan(option: StringOption, values: Options, requestId: string) {
  const periodStart = option('period-start');
  const periodKind = option('period-kind');
  const dates = financeInput(z.object({ month: z.array(period).optional() }), { month: values['month'] });
  const months = [...new Set(dates.month ?? [undefined])];

  if (dates.month && periodStart) {
    throw new InvalidFinanceInput('period-start');
  }

  return financeInput(changePlanSchema, {
    requestId,
    operations: months.map((month) => ({
      kind: 'set_budget',
      budget: {
        accountId: option('account'),
        month,
        periodKind,
        periodStart,
        category: option('category'),
        limitMinor: option('limit-minor'),
        basisMonths: values['basis-month'] ?? (month ? [month] : []),
      },
    })),
  });
}
