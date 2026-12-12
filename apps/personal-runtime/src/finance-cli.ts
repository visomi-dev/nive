import { parseArgs } from 'node:util';

import {
  changePlanSchema,
  changePlanSummary,
  debtPlanReview,
  formatMoney,
  importPlanSchema,
  period,
  safeTerminalText,
  serializeChangePlan,
  type ChangePlan,
  type DailySummary,
} from '@nive/finance';
import { z } from 'zod';

import { formatAccounts, formatBudget, formatDebts, formatTransactions } from './finance-cli-views';
import { financeFailure, financeInput, InvalidFinanceInput } from './finance-errors';
import {
  financePlan,
  financeQuery,
  writeFinanceCommand,
  type financeData,
  type FinanceQuery,
} from './finance-protocol';
import { importBatchInput, importReview, serializeRuntimeImportPlan, type RuntimeImportPlan } from './import-plan';
import { formatShopping, shoppingWriteOperation } from './shopping-cli';
import { requireTerminal, reviewInTerminal, reviewTerminal } from './terminal';
import { readPlan, reviewVaultPlan } from './vault-cli';
import { approveReviewedPlan, callVault } from './vault-socket';
import { writePrivateFile } from './vault-storage';

const commands = {
  'accounts list': ['as-of'],
  'accounts add': ['name', 'currency', 'opening-minor'],
  'accounts rename': ['account', 'name'],
  'accounts archive': ['account', 'plan-out'],
  'accounts record-valuation': ['account', 'date', 'value-minor', 'plan-out'],
  'accounts add-goal': ['account', 'name', 'currency', 'target-minor', 'target-date', 'start-date', 'plan-out'],
  'debt list': ['currency', 'as-of'],
  'debt propose': ['currency', 'monthly-cap-minor', 'strategy', 'start-month', 'plan-out'],
  'tx list': ['account', 'month', 'category', 'kind'],
  'tx add': ['account', 'amount-minor', 'date', 'kind', 'destination', 'goal', 'note', 'category'],
  'tx edit': ['id', 'account', 'amount-minor', 'date', 'destination', 'goal', 'clear-goal', 'note', 'plan-out'],
  'tx void': ['id', 'plan-out'],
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
  'shopping edit': ['id', 'action', 'item', 'name', 'estimate-minor', 'plan-out'],
  'shopping purchase': ['id', 'item', 'amount-minor', 'date', 'note', 'plan-out'],
  summary: ['month', 'today'],
  apply: ['plan'],
  import: ['batch', 'plan-out'],
} as const;
const knownOptions = new Set<string>([...Object.values(commands).flat(), 'request-id', 'json']);

export const financeCommands = new Set(['accounts', 'debt', 'tx', 'budget', 'shopping', 'summary', 'import', 'apply']);
export const financeUsage =
  'Use nive accounts [list|add|rename|archive|record-valuation|add-goal], debt [list|propose], tx [list|add|edit|void|categorize], budget [list|set|carryover], shopping [list|create|edit|purchase], summary [--month YYYY-MM | --today], import --batch <file.json>, or apply --plan <file.json>.';

function parseOptions(args: string[], allowed: string[], multiple: string[]) {
  const options: Record<string, { type: 'boolean' | 'string'; multiple?: boolean }> = {};

  for (const key of allowed) {
    if (key === 'json' || key === 'clear' || key === 'clear-goal' || key === 'today') {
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
type ParsedCommand =
  | { json: boolean; read: FinanceQuery; planOut?: string }
  | { json: boolean; path: string }
  | { json: boolean; batchPath: string; planOut?: string }
  | { json: boolean; plan: ChangePlan; planOut?: string };

function commandOptions(args: string[]) {
  const [group, next, ...rest] = args;
  const hasAction = ['accounts', 'debt', 'tx', 'budget', 'shopping'].includes(group);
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
    'tx list',
    'budget list',
    'budget carryover',
    'shopping list',
    'summary',
    'apply',
    'import',
  ].includes(command);
  const allowed = [...fields, 'json', ...(write ? ['request-id'] : [])];
  const multiple = command === 'budget set' ? ['month', 'basis-month'] : [];

  if (command === 'shopping purchase') {
    multiple.push('item');
  }

  const values = parseOptions(action ? rest : args.slice(1), allowed, multiple);

  return { command, values };
}

export function parseFinanceArgs(args: string[], newId = () => crypto.randomUUID()): ParsedCommand {
  const { command, values } = commandOptions(args);
  const option = (key: string) => {
    const value = values[key];

    return typeof value === 'string' ? value : undefined;
  };
  const month = option('month');
  const json = values['json'] === true;
  const read = (value: unknown) => ({ json, read: financeInput(financeQuery, value) });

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
    case 'tx list':
      return read({
        query: 'transactions',
        filters: { accountId: option('account'), month, category: option('category'), kind: option('kind') },
      });
    case 'budget list':
      return read({ query: 'budgets', month, periodKind: option('period-kind'), date: option('date') });
    case 'budget carryover':
      return { ...read({ query: 'carryovers' }), planOut: option('plan-out') };
    case 'shopping list':
      return read({ query: 'shopping', prefix: option('prefix') });
    case 'summary': {
      const today = values['today'];

      if (today && month !== undefined) {
        throw new InvalidFinanceInput('month');
      }

      return read(today ? { query: 'daily-summary' } : { query: 'summary', month });
    }
    case 'apply': {
      const { plan } = financeInput(z.object({ plan: z.string().min(1) }), { plan: option('plan') });

      return { json, path: plan };
    }
    case 'import': {
      const { batch } = financeInput(z.object({ batch: z.string().min(1) }), { batch: option('batch') });

      return { json, batchPath: batch, planOut: option('plan-out') };
    }
    default: {
      const plan = parseWritePlan(command, option, values, newId);

      return { json, planOut: option('plan-out'), plan };
    }
  }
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
      return command.startsWith('tx ')
        ? transactionWriteOperation(command, option, values)
        : shoppingWriteOperation(command, option, values['item']);
  }
}

function transactionWriteOperation(command: string, option: StringOption, values: Options) {
  const accountId = option('account');
  const movementId = option('id');
  const date = option('date');
  const amountMinor = option('amount-minor');
  const destinationId = option('destination');
  const goalId = option('goal');
  const category = option('category');
  const note = option('note');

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
        changes: { accountId, amountMinor, date, destinationId, goalId: values['clear-goal'] ? null : goalId, note },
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

type Result = Awaited<ReturnType<typeof callVault>> | { status: 'exported'; path: string; summary: string };

const terminalStatuses = new Map([
  ['already_applied', 'This import is already in the vault.'],
  ['applied', 'Import applied.'],
  ['declined', 'Plan declined.'],
]);

function formatDailySummary({ balances, available, pending, recent }: DailySummary): string {
  return [
    'Today',
    'In your accounts',
    ...balances.map(({ currency, balanceMinor }) => `${currency} ${formatMoney(balanceMinor, currency)}`),
    ...(balances.length ? [] : ['No active accounts.']),
    'Available to spend',
    ...available.flatMap((line) => {
      const money = (amount: string) => `${line.currency} ${formatMoney(amount, line.currency)}`;

      return [
        line.overspentMinor === '0' ? money(line.availableMinor) : `Over budget by ${money(line.overspentMinor)}`,
        ...line.periods.map(({ kind, start, end }) => `${kind} · ${start} to ${end}`),
        `Planned ${money(line.plannedMinor)} · Carryover ${money(line.carryoverMinor)} · Spent ${money(line.spentMinor)}`,
      ];
    }),
    ...(available.length ? [] : ['No budget for today’s period.']),
    `Pending carryovers: ${pending}`,
    'Recent movements',
    ...recent.map(({ date, kind, note, currency, amountMinor, accountName, category }) =>
      [
        date,
        kind,
        safeTerminalText(note),
        `${currency} ${formatMoney(amountMinor, currency)}`,
        safeTerminalText(accountName),
        category && safeTerminalText(category),
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    ...(recent.length ? [] : ['No movements yet.']),
  ].join('\n');
}

export function formatFinanceResult(result: Result, json: boolean): string {
  if (json) {
    return JSON.stringify(result);
  }

  if ('path' in result) {
    return `Plan saved to ${safeTerminalText(result.path)}. Review with nive apply --plan.`;
  }

  if ('unresolved' in result) {
    return [
      result.message,
      ...result.unresolved.map(({ group, account, rows }) =>
        [`Group ${group}`, account && 'destination account', rows.length && `rows ${rows.join(', ')}`]
          .filter(Boolean)
          .join(' · '),
      ),
    ].join('\n');
  }

  if (!('data' in result)) {
    return terminalStatuses.get(result.status) ?? 'Plan requires approval.';
  }

  return formatFinanceData(result.data);
}

function formatFinanceData(data: z.infer<typeof financeData>): string {
  if ('debts' in data) {
    return formatDebts(data);
  }

  if ('forecast' in data) {
    return [
      ...debtPlanReview(data.debtTerms, data.forecast),
      ...(data.plan ? ['Export with --plan-out and review with nive apply --plan.'] : []),
    ].join('\n');
  }

  if ('accounts' in data) {
    return formatAccounts(data);
  }

  if ('transactions' in data) {
    return formatTransactions(data);
  }

  if ('budgets' in data) {
    return formatBudget(data);
  }

  if ('proposals' in data) {
    return data.proposals.map(({ explanation }) => safeTerminalText(explanation)).join('\n') || 'No pending carryover.';
  }

  if ('summary' in data) {
    const { month, accounts, totals } = data.summary;

    return [
      month,
      ...totals.map(
        ({ currency, incomeMinor, expenseMinor }) =>
          `${currency} · Income ${formatMoney(incomeMinor, currency)} · Expenses ${formatMoney(expenseMinor, currency)}`,
      ),
      ...accounts.map(
        ({ name, currency, balanceMinor, archived }) =>
          `${safeTerminalText(name)}${archived ? ' (archived)' : ''} · ${currency} ${formatMoney(balanceMinor, currency)}`,
      ),
    ].join('\n');
  }

  if ('dailySummary' in data) {
    return formatDailySummary(data.dailySummary);
  }

  if ('shoppingLists' in data) {
    return formatShopping(data);
  }

  return ['Applied.', ...data.results.map((entry) => Object.values(entry)[0])].join('\n');
}

async function applyPlan(directory: string, plan: ChangePlan | RuntimeImportPlan, signal: AbortSignal, json: boolean) {
  requireTerminal();

  const output = json ? process.stderr : process.stdout;

  if ('batch' in plan) {
    const approved = await reviewInTerminal({ kind: 'import', plan }, reviewTerminal(signal, output));

    if (!approved) {
      return { status: 'declined' };
    }

    return callVault(
      directory,
      { kind: 'apply-plan', plan: approved.draft, importSelections: approved.selections },
      signal,
      async (notice) => approveReviewedPlan(notice, approved.digest),
    );
  }

  const digest = await reviewVaultPlan({ kind: 'changes', plan }, signal, output);

  if (!digest) {
    return { status: 'declined' };
  }

  return callVault(directory, { kind: 'apply-plan', plan }, signal, async (notice) =>
    approveReviewedPlan(notice, digest),
  );
}

export function readFinancePlan(value: unknown) {
  if (importPlanSchema.safeParse(value).success) {
    throw new Error('import_plan_legacy');
  }

  return financeInput(financePlan, value);
}

export async function runFinanceCommand(args: string[], directory: string, signal: AbortSignal) {
  const json = args.includes('--json');

  try {
    const parsed = parseFinanceArgs(args);
    const result = await invokeFinanceCommand(parsed, directory, signal);

    process.stdout.write(`${formatFinanceResult(result, parsed.json)}\n`);

    return 0;
  } catch (error) {
    const result = financeFailure(error);

    if (json) {
      process.stdout.write(`${JSON.stringify({ status: 'error', ...result })}\n`);
    } else {
      process.stderr.write(`${result.message}\n`);

      if (error instanceof InvalidFinanceInput && error.field === 'command') {
        process.stderr.write(`${financeUsage}\n`);
      }
    }

    return signal.aborted ? 130 : 1;
  }
}

async function invokeFinanceCommand(parsed: ParsedCommand, directory: string, signal: AbortSignal): Promise<Result> {
  if ('read' in parsed) {
    const result = await callVault(directory, { kind: 'finance-read', read: parsed.read }, signal);

    if (parsed.planOut !== undefined && 'data' in result && 'plan' in result.data && result.data.plan) {
      const { plan } = result.data;

      return exportPlan(parsed.planOut, serializeChangePlan(plan), changePlanSummary(plan));
    }

    return result;
  }

  if ('path' in parsed) {
    const value = await readPlan(parsed.path);
    const plan = readFinancePlan(value);

    return applyPlan(directory, plan, signal, parsed.json);
  }

  if ('batchPath' in parsed) {
    if (parsed.planOut === undefined) {
      requireTerminal();
    }

    const value = await readPlan(parsed.batchPath);
    const batch = financeInput(importBatchInput, value);
    const prepared = await callVault(directory, { kind: 'prepare-import', batch }, signal);

    if (!('plan' in prepared)) {
      return prepared;
    }

    if (parsed.planOut !== undefined) {
      return exportPlan(parsed.planOut, serializeRuntimeImportPlan(prepared.plan), importReview(prepared.plan).summary);
    }

    return applyPlan(directory, prepared.plan, signal, parsed.json);
  }

  return runFinanceWrite(directory, parsed.plan, parsed.planOut, parsed.json, signal);
}

async function exportPlan(path: string, contents: string, summary: string): Promise<Result> {
  await writePrivateFile(path, contents).catch(() => {
    throw new Error('plan_export_failed');
  });

  return { status: 'exported', path, summary };
}

async function runFinanceWrite(
  directory: string,
  plan: ChangePlan,
  planOut: string | undefined,
  json: boolean,
  signal: AbortSignal,
): Promise<Result> {
  if (planOut !== undefined) {
    return exportPlan(planOut, serializeChangePlan(plan), changePlanSummary(plan));
  }

  const [operation] = plan.operations;

  if (plan.operations.length === 1) {
    const result = await callVault(directory, { kind: 'finance-write', requestId: plan.requestId, operation }, signal);

    if (result.status !== 'approval_required') {
      return result;
    }
  }

  return applyPlan(directory, plan, signal, json);
}
