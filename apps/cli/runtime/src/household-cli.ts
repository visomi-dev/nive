import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { formatMoney, localCalendarDate, safeTerminalText } from '@nive/finance';
import type { z } from 'zod';

import { runtimeErrorOutcome, runtimeResultOutcome } from './runtime-telemetry';
import { formatItemHistory } from './finance-cli-views';
import {
  financeInput,
  historyMonths,
  householdFailure,
  InvalidFinanceInput,
  itemJson,
  stringOption,
} from './finance-errors';
import { householdCapacityMessage } from './household-capacity-copy';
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
  writeHouseholdCommand,
  type householdReply,
  type HouseholdImportIssue,
} from './household-protocol';
import { requireTerminal, reviewHouseholdInTerminal, reviewTerminal } from './terminal';
import { readPlan, reportCliBatchNotice } from './vault-cli';
import { callVault, ReportedBatchNotice, type HouseholdCommand } from './vault-socket';

import type { RuntimeOutcome } from '@visomi-stack/web-shared-observability';

const expenseFields = ['id', 'payer', 'amount-minor', 'date', 'description', 'group', 'items', 'account'];
const contributionFields = ['id', 'member', 'amount-minor', 'date', 'note'];
const fields = new Map([
  ['month', ['month']],
  ['history', ['name', 'months']],
  ['purchase plan', ['date']],
  ['purchase create', ['file']],
  ['purchase edit', ['id', 'name', 'date', 'group', 'manual-estimate-minor']],
  ['purchase repeat', ['id', 'new-id', 'date']],
  ['purchase delete', ['id']],
  ['purchase record', ['id', 'expense-id', 'date', 'payer', 'amount-minor', 'account']],
  ['expense add', expenseFields],
  ['expense edit', expenseFields],
  ['expense void', ['id']],
  ['contribution add', contributionFields],
  ['contribution edit', contributionFields],
  ['contribution void', ['id']],
  ['recurring list', []],
  ['recurring due', ['month']],
  ['recurring record', ['id', 'month', 'expense-id']],
  ['apply', ['changes']],
  ['import', ['file']],
]);

export const householdUsage =
  'Use nive household month [--month YYYY-MM], history --name <item> [--months N], expense|contribution add|edit|void, recurring list|due|record, purchase plan|create|edit|repeat|record|delete, apply --changes <file.json>, or import --file <file.json>.';

export const householdLedgerGroups = new Set([
  'month',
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
  const argStart = ['expense', 'contribution', 'recurring', 'purchase'].includes(group) ? 2 : 1;
  const name = args.slice(0, argStart).join(' ');
  const allowed = fields.get(name);

  if (!allowed) {
    throw new InvalidFinanceInput('command');
  }

  const values = householdOptions(args.slice(argStart), allowed);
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

  if (group === 'purchase') {
    const command = await purchaseCommand(action, option, newId);

    return wrap(command);
  }

  switch (name) {
    case 'history':
      return read({ query: 'item-history', name: option('name'), months: historyMonths(option('months')) });
    case 'month':
      return read({ query: 'month', month });
    case 'recurring list':
      return read({ query: 'recurring-list' });
    case 'recurring due':
      return read({ query: 'recurring-due', month });
    case 'recurring record':
      return write([
        {
          kind: 'post-recurring',
          recurringId: option('id'),
          expenseId: option('expense-id') ?? newId(),
          month: month ?? localCalendarDate(new Date()).slice(0, 7),
        },
      ]);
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

function householdOptions(args: string[], allowed: string[]) {
  const options: Record<string, { type: 'string' | 'boolean' }> = Object.fromEntries(
    [...allowed, 'scope'].map((key) => [key, { type: 'string' }]),
  );

  options['json'] = { type: 'boolean' };

  try {
    return parseArgs({ args, options }).values;
  } catch {
    throw new InvalidFinanceInput('arguments');
  }
}

function householdWrite(operations: unknown) {
  return financeInput(writeHouseholdCommand, { kind: 'household-write', operations });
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
        },
      ]);
    default:
      throw new InvalidFinanceInput('command');
  }
}

function clearable(value: string | undefined) {
  return value === '' ? null : value;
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
  const payerFields = {
    payerId: option('payer'),
    description: option('description'),
    items: itemJson(option('items')),
    group: action === 'edit' ? clearable(groupLabel) : groupLabel,
    account: action === 'edit' ? clearable(accountLabel) : accountLabel,
  };
  const entryFields = {
    date: option('date'),
    amountMinor: option('amount-minor'),
    ...(group === 'expense' ? payerFields : { memberId: option('member'), note: option('note') }),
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

function formatResult(result: z.infer<typeof householdReply> | { status: string }) {
  if (!('data' in result)) {
    return result.status === 'declined' ? 'Plan declined.' : result.status;
  }

  const { data } = result;

  if ('added' in data) {
    return `Added ${data.added} · Skipped ${data.skipped}`;
  }

  if ('entryIds' in data) {
    return ['Applied.', ...data.entryIds].join('\n');
  }

  const money = (amount: string) => `${data.currency} ${formatMoney(amount, data.currency)}`;

  if ('itemHistory' in data) {
    return formatItemHistory(data.itemHistory, data.currency);
  }

  if ('period' in data) {
    return [
      `${data.period.start} – ${data.period.end}`,
      `Estimate ${money(data.estimateMinor)} · Left ${money(data.leftMinor)}`,
      ...data.groups.map(
        ({ group, estimateMinor }) => `${safeTerminalText(group ?? 'No group')} · ${money(estimateMinor)}`,
      ),
      ...data.purchases.flatMap((purchase) => [
        [
          purchase.id,
          purchase.date,
          safeTerminalText(purchase.name),
          purchase.group && safeTerminalText(purchase.group),
          purchase.estimateMinor === undefined ? 'No estimate' : money(purchase.estimateMinor),
          purchase.actualMinor && `Recorded ${money(purchase.actualMinor)}`,
          purchase.archived && 'Archived',
        ]
          .filter(Boolean)
          .join(' · '),
        ...purchase.items.map((item) =>
          [
            item.done ? '  [x]' : '  [ ]',
            item.quantity,
            item.unit && safeTerminalText(item.unit),
            safeTerminalText(item.name),
            item.unitPriceMinor === undefined ? 'No price' : money(item.unitPriceMinor),
          ]
            .filter(Boolean)
            .join(' '),
        ),
      ]),
    ].join('\n');
  }

  if ('recurring' in data) {
    return (
      data.recurring
        .map((item) =>
          [
            item.id,
            safeTerminalText(item.description),
            money(item.amountMinor),
            item.payerId,
            item.date ?? `Day ${item.dayOfMonth}`,
            item.active ? 'Active' : 'Paused',
          ].join(' · '),
        )
        .join('\n') || 'No recurring expenses.'
    );
  }

  return [
    data.month,
    `Spent ${money(data.totals.spentMinor)} · Contributed ${money(data.totals.contributedMinor)}`,
    ...data.totals.members.map(({ id, name, active, paidMinor, contributedMinor }) =>
      [
        id,
        safeTerminalText(name),
        active ? 'Active' : 'Former',
        `Paid ${money(paidMinor)}`,
        `Contributed ${money(contributedMinor)}`,
      ].join(' · '),
    ),
    ...data.expenses.map(({ id, date, amountMinor, payerId, description, group, account, voided }) =>
      [
        id,
        date,
        'Expense',
        money(amountMinor),
        payerId,
        safeTerminalText(description),
        group && safeTerminalText(group),
        account && `Account: ${safeTerminalText(account)}`,
        voided && 'Void',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    ...data.contributions.map(({ id, date, amountMinor, memberId, note, voided }) =>
      [id, date, 'Contribution', money(amountMinor), memberId, note && safeTerminalText(note), voided && 'Void']
        .filter(Boolean)
        .join(' · '),
    ),
  ].join('\n');
}

function writeHouseholdResult(result: z.infer<typeof householdReply> | { status: string }, json: boolean): void {
  if ('data' in result && 'capacity' in result.data) {
    for (const capacity of result.data.capacity ?? []) {
      process.stderr.write(`${householdCapacityMessage(capacity)}\n`);
    }
  }

  process.stdout.write(`${json ? JSON.stringify(result) : formatResult(result)}\n`);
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

    writeHouseholdResult(result, json);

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
