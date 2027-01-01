import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { localCalendarDate } from '@nive/finance';

import { runtimeErrorOutcome, runtimeResultOutcome } from './runtime-telemetry';
import {
  comparisonRulesJson,
  financeInput,
  historyMonths,
  householdFailure,
  InvalidFinanceInput,
  itemJson,
  stringOption,
} from './finance-errors';
import {
  accountCommand,
  clearable,
  householdWrite,
  purchaseItemCommand,
  recurringCommand,
} from './household-cli-changes';
import { writeHouseholdResult } from './household-cli-output';
import { householdProfileCliCommand, householdProfileUsage } from './household-profile-cli';
import {
  householdBatch,
  householdImportByteLimit,
  householdImportFile,
  householdImportIssueLimit,
  householdImportRow,
  householdPurchaseBatch,
  HouseholdImportRowsError,
  householdScopeSelection,
  readHouseholdCommand,
  type HouseholdImportIssue,
} from './household-protocol';
import { requireTerminal, reviewHouseholdInTerminal, reviewTerminal } from './terminal';
import { readPlan, reportCliBatchNotice } from './vault-cli';
import { callVault, ReportedBatchNotice, type HouseholdCommand } from './vault-socket';

import type { RuntimeOutcome } from '@visomi-stack/web-shared-observability';

const expenseFields = [
  'id',
  'payer',
  'amount-minor',
  'date',
  'description',
  'group',
  'items',
  'account',
  'account-id',
  'merchant',
];
const contributionFields = ['id', 'member', 'amount-minor', 'date', 'note', 'account-id'];
const accountOptions = ['id', 'name', 'opening-minor', 'opening-date'];
const purchaseItemFields = ['id', 'item-id', 'name', 'quantity', 'unit', 'unit-price-minor', 'category'];
const recurringFields = ['id', 'description', 'payer', 'amount-minor', 'day-of-month', 'account-id'];
const fields = new Map([
  ['month', ['month']],
  ['months', []],
  ['spending', ['month']],
  ['members', []],
  ['profile create', ['name', 'currency', 'household-name']],
  ['profile rename', ['name']],
  ['to-pay', ['date']],
  ['accounts', []],
  ['accounts add', accountOptions],
  ['accounts edit', accountOptions],
  ['accounts archive', ['id']],
  ['history', ['name', 'months']],
  ['purchase plan', ['date']],
  ['purchase create', ['file']],
  ['purchase edit', ['id', 'name', 'date', 'group', 'manual-estimate-minor']],
  ['purchase repeat', ['id', 'new-id', 'date']],
  ['purchase delete', ['id']],
  ['purchase record', ['id', 'expense-id', 'date', 'payer', 'amount-minor', 'account', 'account-id']],
  ['purchase archive', ['id']],
  ['purchase restore', ['id']],
  ['purchase item-add', purchaseItemFields],
  ['purchase item-edit', purchaseItemFields],
  ['purchase item-remove', ['id', 'item-id']],
  ['purchase item-tick', ['id', 'item-id']],
  ['purchase item-untick', ['id', 'item-id']],
  ['expense add', expenseFields],
  ['expense edit', expenseFields],
  ['expense void', ['id']],
  ['expense compare', ['id', 'rules']],
  ['contribution add', contributionFields],
  ['contribution edit', contributionFields],
  ['contribution void', ['id']],
  ['transfer add', ['id', 'from', 'to', 'amount-minor', 'date', 'note']],
  ['transfer edit', ['id', 'from', 'to', 'amount-minor', 'date', 'note']],
  ['transfer void', ['id']],
  ['recurring list', []],
  ['recurring due', ['month']],
  ['recurring record', ['id', 'month', 'expense-id']],
  ['recurring add', recurringFields],
  ['recurring edit', recurringFields],
  ['recurring pause', ['id']],
  ['recurring resume', ['id']],
  ['apply', ['changes']],
  ['import', ['file']],
]);

export const householdUsage =
  'Use nive household month [--month YYYY-MM], accounts [add|edit|archive], history --name <item> [--months N], expense|contribution|transfer add|edit|void, apply --changes <file.json>, or import --file <file.json>.\n' +
  'Use nive household spending [--month YYYY-MM] to compare spending, months for activity totals, or members for active participants and available roles. Add --scope <id> to choose a Household.\n' +
  'Use nive household to-pay [--date YYYY-MM-DD] to see pending payments for this half-month and the next.\n' +
  'Use nive household expense compare --id <expense-id> [--rules <JSON>] to see what changed in a purchase.\n' +
  'Use accounts add --id <uuid> --name <name> [--opening-minor=<signed minor units>] [--opening-date YYYY-MM-DD], accounts edit --id <uuid> with at least one of those fields, or accounts archive --id <uuid>.\n' +
  'Use purchase plan|create|edit|repeat|record|archive|restore|delete or purchase item-add|item-edit|item-remove|item-tick|item-untick with --id <purchase-id> --item-id <item-uuid>. Use --name, --quantity, --unit, --unit-price-minor, and --category <key|automatic> for item details.\n' +
  `Use recurring list|due|record or recurring add|edit|pause|resume with --id <uuid>. Use --description, --payer, --amount-minor, --day-of-month, and optional --account-id for recurring expense details.\n${householdProfileUsage}`;

export const householdLedgerGroups = new Set([
  'month',
  'months',
  'spending',
  'members',
  'profile',
  'to-pay',
  'accounts',
  'transfer',
  'history',
  'expense',
  'contribution',
  'recurring',
  'purchase',
  'apply',
  'import',
]);

async function readImportJson(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => {
    throw new Error('household_import_file');
  });

  try {
    const info = await file.stat();

    if (!info.isFile() || info.size > householdImportByteLimit) {
      throw new Error('household_import_file');
    }

    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;

    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);

      if (bytesRead === 0) {
        break;
      }

      length += bytesRead;
    }

    if (length !== info.size) {
      throw new Error('household_import_file');
    }

    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) as unknown;
  } catch {
    throw new Error('household_import_file');
  } finally {
    await file.close();
  }
}

async function readHouseholdImport(path: string, requestedScope?: string) {
  const contents = await readImportJson(path);
  const file = householdImportFile.safeParse(contents);

  if (!file.success) {
    throw new Error('household_import_format');
  }

  const { scopeId, rows } = file.data;

  if (requestedScope !== undefined && requestedScope !== scopeId) {
    throw new Error('household_import_scope');
  }

  const issues: HouseholdImportIssue[] = [];
  const parsed = rows.flatMap((row, index) => {
    const result = householdImportRow.safeParse(row);

    if (result.success) {
      return [result.data];
    }

    if (issues.length < householdImportIssueLimit) {
      issues.push({ row: index + 1, reason: 'invalid_row' });
    }

    return [];
  });

  if (issues.length) {
    throw new HouseholdImportRowsError(issues);
  }

  return { scopeId, rows: parsed };
}

export async function parseHouseholdArgs(args: string[], newId = () => crypto.randomUUID()) {
  const [group, action] = args;
  const { name, values } = householdOptions(args);
  const option = stringOption(values);
  const { scopeId } = financeInput(householdScopeSelection, { scopeId: option('scope') });
  const month = option('month');
  const json = values['json'] === true;
  const wrap = (
    command: HouseholdCommand['command'],
    scope = scopeId,
  ): { command: HouseholdCommand; json: boolean } => ({
    json,
    command: { kind: 'household', scopeId: scope, command },
  });
  const read = (query: unknown) =>
    wrap(
      financeInput(readHouseholdCommand, {
        kind: 'household-read',
        read: query,
      }),
    );
  const write = (operations: unknown) => wrap(householdWrite(operations));

  if (group === 'accounts') {
    return wrap(accountCommand(name, option));
  }

  if (group === 'recurring') {
    return wrap(recurringCommand(action, option, newId));
  }

  if (group === 'purchase') {
    const command = await purchaseCommand(action, option, newId);

    return wrap(command);
  }

  if (group === 'profile') {
    // householdOptions accepts only the registered profile subcommands.
    return wrap(householdProfileCliCommand(action as 'create' | 'rename', option));
  }

  switch (name) {
    case 'expense compare':
      return read({
        query: 'shopping-comparison',
        expenseId: option('id'),
        rules: comparisonRulesJson(option('rules')),
      });
    case 'history':
      return read({ query: 'item-history', name: option('name'), months: historyMonths(option('months')) });
    case 'month':
      return read({ query: 'month', month });
    case 'spending':
      return read({ query: 'spending', month });
    case 'months':
    case 'members':
      return read({ query: name });
    case 'to-pay':
      return read({ query: 'to-pay', date: option('date') });
    case 'apply': {
      const file = requiredFileOption(option('changes'), 'changes');
      const batch = await readPlan(file);

      return write(financeInput(householdBatch, batch));
    }
    case 'import': {
      const path = requiredFileOption(option('file'), 'file');
      const file = await readHouseholdImport(path, scopeId);

      return wrap({ kind: 'household-import', ...file }, file.scopeId);
    }
    default:
      return write([entryOperation(group, action, option, newId)]);
  }
}

function requiredFileOption(value: string | undefined, field: string): string {
  if (!value) {
    throw new InvalidFinanceInput(field);
  }

  return value;
}

function householdOptions(args: string[]) {
  const [group, action] = args;
  const subcommand = `${group} ${action}`;
  const name = fields.has(subcommand) ? subcommand : group;
  const allowed = fields.get(name);

  if (!allowed) {
    throw new InvalidFinanceInput('command');
  }

  const options: Record<string, { type: 'string' | 'boolean' }> = Object.fromEntries(
    [...allowed, 'scope'].map((key) => [key, { type: 'string' }]),
  );

  options['json'] = { type: 'boolean' };

  try {
    return { name, values: parseArgs({ args: args.slice(name === group ? 1 : 2), options }).values };
  } catch {
    throw new InvalidFinanceInput('arguments');
  }
}

async function purchaseCommand(
  action: string,
  option: (key: string) => string | undefined,
  newId: () => string,
): Promise<HouseholdCommand['command']> {
  switch (action) {
    case 'plan':
      return financeInput(readHouseholdCommand, {
        kind: 'household-read',
        read: { query: 'purchase-plan', date: option('date') },
      });
    case 'create': {
      const file = option('file');

      if (!file) {
        throw new InvalidFinanceInput('file');
      }

      const contents = await readPlan(file);
      const purchases = financeInput(householdPurchaseBatch, contents);

      return householdWrite(purchases.map((value) => ({ kind: 'create-purchase', value })));
    }
    case 'edit':
      return householdWrite([
        {
          kind: 'edit-purchase',
          id: option('id'),
          changes: {
            name: option('name'),
            date: option('date'),
            group: clearable(option('group')),
            manualEstimateMinor: clearable(option('manual-estimate-minor')),
          },
        },
      ]);
    case 'repeat':
      return householdWrite([
        { kind: 'repeat-purchase', id: option('id'), newId: option('new-id') ?? newId(), date: option('date') },
      ]);
    case 'delete':
      return householdWrite([{ kind: 'delete-purchase', id: option('id') }]);
    case 'record':
      return householdWrite([
        {
          kind: 'record-purchase',
          id: option('id'),
          expenseId: option('expense-id') ?? newId(),
          date: option('date') ?? localCalendarDate(),
          payerId: option('payer'),
          amountMinor: option('amount-minor'),
          account: option('account'),
          accountId: option('account-id'),
        },
      ]);
    default:
      return purchaseItemCommand(action, option);
  }
}

function entryOperation(
  group: string,
  action: string,
  option: (key: string) => string | undefined,
  newId: () => string,
) {
  const id = option('id');
  const kind = `${action}-${group}`;

  if (action === 'void') {
    return { kind, id };
  }

  const groupLabel = option('group');
  const accountLabel = option('account');
  const merchantId = option('merchant');
  const payerFields = {
    payerId: option('payer'),
    description: option('description'),
    items: itemJson(option('items')),
    merchantId: action === 'edit' ? clearable(merchantId) : merchantId,
    group: action === 'edit' ? clearable(groupLabel) : groupLabel,
    account: action === 'edit' ? clearable(accountLabel) : accountLabel,
  };

  function entryDetails() {
    if (group === 'transfer') {
      return { fromAccountId: option('from'), toAccountId: option('to'), note: option('note') };
    }

    const accountId = option('account-id');
    const accountFields = { accountId: action === 'edit' ? clearable(accountId) : accountId };

    return group === 'expense'
      ? { ...payerFields, ...accountFields }
      : { ...accountFields, memberId: option('member'), note: option('note') };
  }

  const entryFields = {
    date: option('date'),
    amountMinor: option('amount-minor'),
    ...entryDetails(),
  };

  if (action === 'add') {
    return { kind, value: { id: id ?? newId(), ...entryFields } };
  }

  const changes = Object.fromEntries(Object.entries(entryFields).filter(([, value]) => value !== undefined));

  if (!Object.keys(changes).length) {
    throw new InvalidFinanceInput('changes');
  }

  return { kind, id, changes };
}

export async function runHouseholdLedgerCommand(
  args: string[],
  directory: string,
  signal: AbortSignal,
  finish?: (outcome: RuntimeOutcome) => void,
) {
  const jsonOutput = args.includes('--json');

  try {
    const output = jsonOutput ? process.stderr : process.stdout;

    if (args[0] === 'import') {
      requireTerminal();
      requireTerminal(output);
    }

    const { json, command } = await parseHouseholdArgs(args);
    const result = await callVault(
      directory,
      command,
      signal,
      async (notice, reviewSignal) => {
        if (!('approvalDigest' in notice) || !notice.householdReview) {
          throw new Error('plan_changed');
        }

        requireTerminal(output);

        return reviewHouseholdInTerminal(
          notice.householdReview,
          notice.approvalDigest,
          reviewTerminal(reviewSignal, output),
        );
      },
      reportCliBatchNotice(json),
    );

    writeHouseholdResult(result, json, command.command);

    finish?.(runtimeResultOutcome(result, signal));

    return 0;
  } catch (error) {
    const result = householdFailure(error);

    finish?.(runtimeErrorOutcome(result.error, signal));

    if (error instanceof ReportedBatchNotice && !jsonOutput) {
      return signal.aborted ? 130 : 1;
    }

    if (jsonOutput) {
      process.stdout.write(`${JSON.stringify({ status: 'error', ...result })}\n`);

      if ('capacity' in result) {
        process.stderr.write(`${result.message}\n`);
      }
    } else {
      const message =
        result.error === 'household_import_locked' ? result.message : `${result.message} (${result.error})`;

      process.stderr.write(`${message}\n`);

      if (error instanceof InvalidFinanceInput && error.field === 'command') {
        process.stderr.write(`${householdUsage}\n`);
      }
    }

    return signal.aborted ? 130 : 1;
  }
}
