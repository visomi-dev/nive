import { parseArgs } from 'node:util';

import {
  changePlanSchema,
  changePlanSummary,
  period,
  safeTerminalText,
  serializeChangePlan,
  type ChangePlan,
} from '@nive/finance';
import { z } from 'zod';

import { runtimeErrorOutcome, runtimeResultOutcome } from './runtime-telemetry';
import { accountWriteOperation } from './finance-cli-accounts';
import { reportSelection } from './finance-cli-reports';
import { parseTransactionArgs, runShareCommand, transactionWriteOperation } from './finance-cli-transactions';
import { formatFinanceData } from './finance-cli-views';
import {
  financeFailure,
  financeInput,
  householdShareFailure,
  InvalidFinanceInput,
  stringOption,
} from './finance-errors';
import {
  financePlan,
  financeQuery,
  hasBalanceChange,
  writeFinanceCommand,
  type FinanceQuery,
} from './finance-protocol';
import { importBatchInput, importReview, serializeRuntimeImportPlan, type RuntimeImportPlan } from './import-plan';
import type { HouseholdShareInput } from './household-protocol';
import { shoppingWriteOperation } from './shopping-cli';
import { requireTerminal, reviewInTerminal, reviewLinesInTerminal, reviewTerminal } from './terminal';
import { readPlan, reportCliBatchNotice, reviewVaultPlan } from './vault-cli';
import { approveReviewedPlan, callVault, ReportedBatchNotice } from './vault-socket';
import { readPlanForApply, unwrapExportedPlan, writeExportedPlan } from './exported-plan';

import type { RuntimeOutcome } from '@visomi-stack/web-shared-observability';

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
  import: ['batch', 'plan-out'],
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
  'Use nive accounts [list|add|rename|archive|set-balance|set-profile|record-valuation|add-goal], debt [list|propose|cancel], goals [list|propose], tx [list|add|edit|void|categorize|history], budget [list|set|carryover], shopping [list|create|edit|purchase], summary [--month YYYY-MM | --today], import --batch <file.json>, or apply --plan <file.json>.\n' +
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
    case 'import': {
      const { batch } = financeInput(z.object({ batch: z.string().min(1) }), { batch: option('batch') });

      return { json, batchPath: batch, planOut: option('plan-out') };
    }
    default: {
      const report = reportSelection(command, option, values['today'] === true);

      return report
        ? read(report)
        : { json, planOut: option('plan-out'), plan: parseWritePlan(command, option, values, newId) };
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

type Result = Awaited<ReturnType<typeof callVault>> | { status: 'exported'; path: string; summary: string };

const terminalStatuses = new Map([
  ['already_applied', 'This import is already in the vault.'],
  ['applied', 'Import applied.'],
  ['declined', 'Plan declined.'],
]);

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
      reportCliBatchNotice(json),
    );
  }

  if (hasBalanceChange(plan)) {
    return callVault(
      directory,
      { kind: 'apply-plan', plan },
      signal,
      (notice, lifetime) => {
        if (!('approvalDigest' in notice) || !notice.financeReview) {
          throw new Error('plan_changed');
        }

        return reviewLinesInTerminal(
          changePlanSummary(plan),
          notice.approvalDigest,
          notice.financeReview,
          reviewTerminal(lifetime, output),
        );
      },
      reportCliBatchNotice(json),
    );
  }

  const digest = await reviewVaultPlan({ kind: 'changes', plan }, signal, output);

  if (!digest) {
    return { status: 'declined' };
  }

  return callVault(
    directory,
    { kind: 'apply-plan', plan },
    signal,
    async (notice) => approveReviewedPlan(notice, digest),
    reportCliBatchNotice(json),
  );
}

export function readFinancePlan(input: unknown) {
  const value = unwrapExportedPlan(input);

  return financeInput(financePlan, value);
}

export async function runFinanceCommand(
  args: string[],
  directory: string,
  signal: AbortSignal,
  finish?: (outcome: RuntimeOutcome) => void,
) {
  const json = args.includes('--json');

  try {
    const parsed = parseFinanceArgs(args);
    const result = await invokeFinanceCommand(parsed, directory, signal);

    process.stdout.write(`${formatFinanceResult(result, parsed.json)}\n`);

    finish?.(runtimeResultOutcome(result, signal));

    return 0;
  } catch (error) {
    const share = args[0] === 'tx' && args[1] === 'share';
    const result = share ? householdShareFailure(error) : financeFailure(error);

    finish?.(runtimeErrorOutcome(result.error, signal));

    if (error instanceof ReportedBatchNotice && !json) {
      return signal.aborted ? 130 : 1;
    }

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
  if ('share' in parsed) {
    return runShareCommand(directory, parsed.share, parsed.json, signal);
  }

  if ('read' in parsed) {
    const result = await callVault(
      directory,
      { kind: 'finance-read', read: parsed.read },
      signal,
      undefined,
      reportCliBatchNotice(parsed.json),
    );

    if (parsed.planOut !== undefined && 'data' in result && 'plan' in result.data && result.data.plan) {
      const { plan } = result.data;

      return exportPlan(parsed.planOut, serializeChangePlan(plan), changePlanSummary(plan), signal);
    }

    return result;
  }

  if ('path' in parsed) {
    const file = await readPlanForApply(parsed.path);
    const plan = readFinancePlan(file.value);
    const result = await applyPlan(directory, plan, signal, parsed.json);

    await file.complete(result.status);

    return result;
  }

  if ('batchPath' in parsed) {
    if (parsed.planOut === undefined) {
      requireTerminal();
    }

    const value = await readPlan(parsed.batchPath);
    const batch = financeInput(importBatchInput, value);
    const prepared = await callVault(
      directory,
      { kind: 'prepare-import', batch },
      signal,
      undefined,
      reportCliBatchNotice(parsed.json),
    );

    if (prepared.status !== 'prepared' || !('plan' in prepared)) {
      return prepared;
    }

    if (parsed.planOut !== undefined) {
      return exportPlan(
        parsed.planOut,
        serializeRuntimeImportPlan(prepared.plan),
        importReview(prepared.plan).summary,
        signal,
      );
    }

    return applyPlan(directory, prepared.plan, signal, parsed.json);
  }

  return runFinanceWrite(directory, parsed.plan, parsed.planOut, parsed.json, signal);
}

async function exportPlan(path: string, contents: string, summary: string, signal: AbortSignal): Promise<Result> {
  await writeExportedPlan(path, contents, signal).catch(() => {
    signal.throwIfAborted();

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
  const [operation] = plan.operations;
  const prepareValuation = plan.operations.length === 1 && operation.kind === 'record_valuation';

  if (planOut !== undefined && !prepareValuation) {
    return exportPlan(planOut, serializeChangePlan(plan), changePlanSummary(plan), signal);
  }

  if (hasBalanceChange(plan)) {
    return applyPlan(directory, plan, signal, json);
  }

  if (plan.operations.length === 1) {
    const result = await callVault(
      directory,
      { kind: 'finance-write', requestId: plan.requestId, operation },
      signal,
      undefined,
      reportCliBatchNotice(json),
    );

    if (result.status !== 'approval_required') {
      return result;
    }

    if ('summary' in result && result.plan) {
      if (planOut !== undefined) {
        return exportPlan(planOut, serializeChangePlan(result.plan), result.summary, signal);
      }

      return applyPlan(directory, result.plan, signal, json);
    }
  }

  return applyPlan(directory, plan, signal, json);
}
