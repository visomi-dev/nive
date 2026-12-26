import { parseArgs } from 'node:util';

import { formatMoney, localCalendarDate, safeTerminalText } from '@nive/finance';
import type { z } from 'zod';

import { runtimeErrorOutcome, runtimeResultOutcome } from './runtime-telemetry';
import { financeInput, householdFailure, InvalidFinanceInput } from './finance-errors';
import { householdCapacityMessage } from './household-capacity-copy';
import {
  householdBatch,
  householdScopeSelection,
  readHouseholdCommand,
  writeHouseholdCommand,
  type householdReply,
} from './household-protocol';
import { requireTerminal, reviewLinesInTerminal, terminalQuestion } from './terminal';
import { readPlan, reportCliBatchNotice } from './vault-cli';
import { callVault, ReportedBatchNotice, type HouseholdCommand } from './vault-socket';

import type { RuntimeOutcome } from '@visomi-stack/web-shared-observability';

const expenseFields = ['id', 'payer', 'amount-minor', 'date', 'description'];
const contributionFields = ['id', 'member', 'amount-minor', 'date', 'note'];
const fields = new Map([
  ['month', ['month']],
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
]);

export const householdUsage =
  'Use nive household month [--month YYYY-MM], expense|contribution add|edit|void, recurring list|due|record, or apply --changes <file.json>.';

export const householdLedgerGroups = new Set(['month', 'expense', 'contribution', 'recurring', 'apply']);

export async function parseHouseholdArgs(args: string[], newId = () => crypto.randomUUID()) {
  const [group, action] = args;
  const hasAction = ['expense', 'contribution', 'recurring'].includes(group);
  const name = hasAction ? `${group} ${action}` : group;
  const allowed = fields.get(name);

  if (!allowed) {
    throw new InvalidFinanceInput('command');
  }

  const options: Record<string, { type: 'string' | 'boolean' }> = Object.fromEntries(
    [...allowed, 'scope'].map((key) => [key, { type: 'string' }]),
  );

  options['json'] = { type: 'boolean' };
  const parse = () => parseArgs({ args: args.slice(hasAction ? 2 : 1), options }).values;
  let values: ReturnType<typeof parse>;

  try {
    values = parse();
  } catch {
    throw new InvalidFinanceInput('arguments');
  }

  const option = (key: string) => {
    const value = values[key];

    return typeof value === 'string' ? value : undefined;
  };
  const { scopeId } = financeInput(householdScopeSelection, { scopeId: option('scope') });
  const month = option('month');
  const json = values['json'] === true;
  const wrap = (command: HouseholdCommand['command']): { command: HouseholdCommand; json: boolean } => ({
    json,
    command: { kind: 'household', scopeId, command },
  });
  const read = (query: string) =>
    wrap(
      financeInput(readHouseholdCommand, {
        kind: 'household-read',
        read: { query, ...(query !== 'recurring-list' && { month }) },
      }),
    );
  const write = (operations: unknown) =>
    wrap(financeInput(writeHouseholdCommand, { kind: 'household-write', operations }));

  switch (name) {
    case 'month':
      return read('month');
    case 'recurring list':
      return read('recurring-list');
    case 'recurring due':
      return read('recurring-due');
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
      const file = option('changes');

      if (!file) {
        throw new InvalidFinanceInput('changes');
      }

      const batch = await readPlan(file);

      return write(financeInput(householdBatch, batch));
    }
    default:
      return write([entryOperation(group, action, option, newId)]);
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

  const entryFields = {
    date: option('date'),
    amountMinor: option('amount-minor'),
    ...(group === 'expense'
      ? { payerId: option('payer'), description: option('description') }
      : { memberId: option('member'), note: option('note') }),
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

  if ('entryIds' in data) {
    return ['Applied.', ...data.entryIds].join('\n');
  }

  const money = (amount: string) => `${data.currency} ${formatMoney(amount, data.currency)}`;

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
    ...data.expenses.map(({ id, date, amountMinor, payerId, description, voided }) =>
      [id, date, 'Expense', money(amountMinor), payerId, safeTerminalText(description), voided && 'Void']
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
    const { json, command } = await parseHouseholdArgs(args);
    const output = json ? process.stderr : process.stdout;
    const result = await callVault(
      directory,
      command,
      signal,
      async (notice) => {
        if (!('approvalDigest' in notice) || !notice.householdReview) {
          throw new Error('plan_changed');
        }

        requireTerminal();

        const { scopeId, revision, lines } = notice.householdReview;

        return reviewLinesInTerminal(`Household ${scopeId} · Revision ${revision}`, notice.approvalDigest, lines, {
          isTTY: output.isTTY,
          rows: output.rows,
          write: (line) => output.write(line),
          question: (prompt) => terminalQuestion(prompt, signal, false, output),
        });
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
      process.stderr.write(`${result.message} (${result.error})\n`);

      if (error instanceof InvalidFinanceInput && error.field === 'command') {
        process.stderr.write(`${householdUsage}\n`);
      }
    }

    return signal.aborted ? 130 : 1;
  }
}
