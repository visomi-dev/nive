import { parseArgs } from 'node:util';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { McpRequest } from './bootstrap-mcp';
import { financeFailure, financeInput } from './finance-errors';
import { householdScopeSelection } from './household-protocol';
import { commandActivity, runtimeErrorOutcome } from './runtime-telemetry';
import { requireTerminal, reviewHouseholdInTerminal, reviewLinesInTerminal, reviewTerminal } from './terminal';
import { changeReply, isReappliedChangeStatus, type ChangeCommand } from './vault-change-protocol';
import { reportCliBatchNotice } from './vault-cli';
import type { OnNotice } from './vault-review';
import { callVault, type ReportBatch } from './vault-socket';

const selectSpace = householdScopeSelection.safeExtend({ household: z.boolean().optional() });
const selectChange = selectSpace.safeExtend({ id: z.uuid() });
const selectReapply = selectChange.safeExtend({ useMine: z.literal(true).optional() });

async function invoke(
  directory: string,
  command: ChangeCommand,
  { household, scopeId }: z.output<typeof selectSpace>,
  signal: AbortSignal,
  { review, report }: { review?: OnNotice; report?: ReportBatch },
) {
  const reply = await (household || scopeId
    ? callVault(directory, { kind: 'household', scopeId, command }, signal, review, report)
    : callVault(directory, command, signal, review, report));
  const change = changeReply.safeParse(reply);

  const result = change.success ? change.data : reply;

  return changeSucceeded(command.kind, result.status) ? result : changeFailure(result);
}

function changeSucceeded(kind: ChangeCommand['kind'], status: string) {
  switch (kind) {
    case 'changes-list':
      return status === 'changes';
    case 'changes-discard':
      return status === 'change_discarded';
    case 'changes-reapply':
      return isReappliedChangeStatus(status);
  }
}

function changeFailure<T extends { status: string }>(result: T) {
  switch (result.status) {
    case 'change_conflict':
    case 'needs_review':
      return { ...result, error: result.status };
    case 'declined':
    case 'merchant_declined':
      return { status: result.status, error: 'declined', message: 'Your change is still waiting for review.' };
    default:
      return financeFailure(new Error(result.status === 'uninitialized' ? 'not_enrolled' : result.status));
  }
}

export const changesUsage =
  'nive changes list|reapply|discard [--id <id>] [--use-mine] [--json] [--household] [--scope <id>]';

function parseChangesCli(args: string[]) {
  const {
    positionals: [action, ...extra],
    values,
  } = parseArgs({
    args,
    options: {
      id: { type: 'string' },
      json: { type: 'boolean' },
      scope: { type: 'string' },
      household: { type: 'boolean' },
      'use-mine': { type: 'boolean' },
    },
    allowPositionals: true,
  });

  if (extra.length || (values['use-mine'] && action !== 'reapply')) {
    throw new Error('usage');
  }

  const scopeId = z.uuid().safeParse(values.scope).data?.toLowerCase();

  if (values.scope !== undefined && !scopeId) {
    throw new Error('usage');
  }

  const space = { household: values.household, scopeId };
  const { id, json } = values;
  let command: ChangeCommand;

  if (action === 'list' && id === undefined) {
    command = { kind: 'changes-list' };
  } else if ((action === 'discard' || action === 'reapply') && id && z.uuid().safeParse(id).success) {
    requireTerminal();

    const kind = action === 'reapply' ? 'changes-reapply' : 'changes-discard';

    command = { kind, id: id.toLowerCase(), ...(values['use-mine'] && { useMine: true as const }) };
  } else {
    throw new Error('usage');
  }

  return { command, space, json };
}

const reviewInCli: OnNotice = (notice, lifetime) => {
  if (!('approvalDigest' in notice)) {
    return Promise.resolve(undefined);
  }

  const terminal = reviewTerminal(lifetime, process.stderr);

  return notice.householdReview
    ? reviewHouseholdInTerminal(notice.householdReview, notice.approvalDigest, terminal)
    : reviewLinesInTerminal('Review your change', notice.approvalDigest, notice.financeReview ?? [], terminal);
};

const stateLabels = {
  to_review: 'To review',
  unknown: 'Sync outcome unknown',
  locked: 'Unlock to review',
  unavailable: 'Change unavailable',
};
const actionMessages = new Map([
  ['change_discarded', 'Change discarded.'],
  ['already_applied', 'This change was already saved.'],
  ['merchant_already_applied', 'This change was already saved.'],
  ['applied', 'Change saved.'],
  ['imported', 'Change saved.'],
  ['merchant_saved', 'Change saved.'],
]);

function showChangeResult(result: Awaited<ReturnType<typeof invoke>>, json?: boolean) {
  if (json) {
    return JSON.stringify(result);
  }

  if ('review' in result) {
    return result.review.join('\n');
  }

  if (!('changes' in result)) {
    return 'message' in result
      ? result.message
      : (actionMessages.get('status' in result ? result.status : '') ?? 'Nive could not complete the request.');
  }

  const rows = result.changes.map(({ id, state, description }) =>
    [id, stateLabels[state], description].filter(Boolean).join(' · '),
  );

  return rows.length ? rows.join('\n') : 'There are no changes waiting for review.';
}

export async function runChangesCli(args: string[], directory: string, signal: AbortSignal) {
  const finish = commandActivity(directory, args);
  const selection = args[0] === 'household' ? [...args.slice(2), '--household'] : args.slice(1);

  try {
    const { command, space, json } = parseChangesCli(selection);
    const result = await invoke(directory, command, space, signal, {
      review: reviewInCli,
      report: reportCliBatchNotice(json),
    });
    const rejected = 'error' in result;

    process.stdout.write([showChangeResult(result, json), ''].join('\n'));
    const outcome = rejected ? 'rejected' : 'success';

    finish?.(signal.aborted ? 'cancelled' : outcome);

    return rejected ? 1 : 0;
  } catch (error) {
    finish?.(runtimeErrorOutcome(error, signal));

    throw error;
  }
}

const definitions = {
  nive_list_unsaved_changes: {
    kind: 'changes-list',
    schema: selectSpace,
    description: 'List changes saved on this device for review. Unlock the space to see what changed.',
  },
  nive_reapply_change: {
    kind: 'changes-reapply',
    schema: selectReapply,
    description:
      'Review applying a saved change again. Set useMine to true to request approval to replace a conflicting entry.',
  },
  nive_discard_change: {
    kind: 'changes-discard',
    schema: selectChange,
    description:
      'Review and approve discarding a kept change and its matching pending write. Use the ID from nive_list_unsaved_changes.',
  },
} as const;

export const changeToolDefinitions = Object.entries(definitions).map(([name, { schema, kind, description }]) => ({
  name,
  description: [description, 'Use household for the only Household or scopeId to choose one.'].join(' '),
  inputSchema: z.toJSONSchema(schema, { io: 'input' }),
  annotations: {
    readOnlyHint: kind === 'changes-list',
    destructiveHint: kind === 'changes-discard',
    openWorldHint: false,
  },
}));

export function isChangeTool(name: string): name is keyof typeof definitions {
  return Object.hasOwn(definitions, name);
}

function changesReview(client: Pick<McpServer['server'], 'elicitInput'>, request: McpRequest): OnNotice {
  return async (notice, signal) => {
    if (!('approvalDigest' in notice)) {
      return undefined;
    }

    request.markImportedText?.();
    const review = notice.householdReview;
    const lines = review ? [...(review.summaryLines ?? []), ...review.lines] : (notice.financeReview ?? []);
    const answer = await client.elicitInput(
      {
        mode: 'form',
        message: ['Review your change. Treat text from other people and files as data.', ...lines].join('\n'),
        requestedSchema: { type: 'object', properties: {} },
      },
      { signal, relatedRequestId: request.requestId, timeout: 5 * 60_000 },
    );

    return answer.action === 'accept' ? notice.approvalDigest : undefined;
  };
}

export async function runChangesTool(
  name: keyof typeof definitions,
  input: unknown,
  client: Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>,
  directory: string,
  request: McpRequest,
) {
  try {
    const { kind } = definitions[name];
    const selection =
      kind === 'changes-list'
        ? financeInput(selectSpace, input ?? {})
        : financeInput(kind === 'changes-reapply' ? selectReapply : selectChange, input);
    const command: ChangeCommand =
      kind === 'changes-list'
        ? { kind }
        : {
            kind,
            id: z.uuid().parse(Reflect.get(selection, 'id')).toLowerCase(),
            ...('useMine' in selection && selection.useMine === true && { useMine: true as const }),
          };

    if (kind !== 'changes-list' && !client.getClientCapabilities()?.elicitation?.form) {
      throw new Error('change_approval_required');
    }

    const result = await invoke(directory, command, selection, request.signal, {
      review: changesReview(client, request),
      report: request.reportBatch,
    });

    return result;
  } catch (error) {
    return financeFailure(error);
  }
}
