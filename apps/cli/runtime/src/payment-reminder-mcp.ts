import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import type { McpRequest } from './bootstrap-mcp';
import { financeFailure, financeInput } from './finance-errors';
import { callPaymentReminder, type CallPaymentReminder } from './payment-reminder-client';
import {
  paymentReminderCommand,
  paymentReminderInputs,
  type PaymentReminderCommand,
} from './payment-reminder-protocol';

const tools = {
  nive_list_payment_reminders: {
    action: 'list',
    description: 'List payment reminders and match them to debts in the unlocked Personal vault.',
  },
  nive_save_payment_reminder: {
    action: 'save',
    description:
      'Create or replace a reminder for an active Personal debt. Use YYYY-MM-DD, HH:mm, an IANA time zone, and once or monthly. Omitted day uses the current schedule or a suggestion based on the debt’s payment day. The time zone defaults to this computer’s zone.',
  },
  nive_remove_payment_reminder: {
    action: 'remove',
    description: 'Remove a payment reminder by its Personal debt account ID.',
  },
  nive_mark_payment_reminder_paid: {
    action: 'paid',
    description: 'Mark a payment reminder as paid. No movement will be recorded.',
  },
  nive_postpone_payment_reminder: {
    action: 'tomorrow',
    description: 'Move the current payment reminder occurrence to tomorrow in its saved time zone.',
  },
} as const;

type ReminderTool = keyof typeof tools;
type ApprovalClient = Pick<McpServer['server'], 'getClientCapabilities' | 'elicitInput'>;

export const paymentReminderTools = Object.entries(tools).map(([name, { action, description }]) => ({
  name,
  description,
  inputSchema: z.toJSONSchema(paymentReminderInputs[action]),
  annotations: {
    readOnlyHint: action === 'list',
    destructiveHint: ['save', 'remove', 'paid'].includes(action),
    idempotentHint: action === 'list' || action === 'remove',
    openWorldHint: false,
  },
}));

export function isPaymentReminderTool(name: string): name is ReminderTool {
  return Object.hasOwn(tools, name);
}

export async function runPaymentReminderTool(
  name: ReminderTool,
  raw: unknown,
  {
    client,
    directory,
    request,
    invoke,
  }: {
    client: ApprovalClient;
    directory: string;
    request: McpRequest;
    invoke: CallPaymentReminder;
  },
) {
  try {
    const { action } = tools[name];
    const input = financeInput<Record<string, unknown>>(paymentReminderInputs[action], raw ?? {});
    const command = financeInput(paymentReminderCommand, {
      kind: 'payment-reminders',
      command: { action, ...input },
    });

    if (request.requiresApproval && command.command.action !== 'list') {
      const answer = await confirmReminder(client, command.command, request);

      if (answer !== 'accept') {
        return answer === 'unavailable'
          ? {
              status: 'approval_required',
              message: 'Approve this change in your MCP client or use nive reminders in a terminal.',
            }
          : { status: answer };
      }
    }

    const result = await callPaymentReminder(invoke, directory, command, request.signal);

    return result;
  } catch (error) {
    return request.signal.aborted ? { status: 'cancelled' } : financeFailure(error);
  }
}

async function confirmReminder(
  client: ApprovalClient,
  command: Exclude<PaymentReminderCommand['command'], { action: 'list' }>,
  request: McpRequest,
) {
  if (!client.getClientCapabilities()?.elicitation?.form) {
    return 'unavailable';
  }

  const prompts = {
    save: 'Save or replace the payment reminder',
    remove: 'Remove the payment reminder',
    paid: 'Mark the payment reminder as paid without recording a movement',
    tomorrow: 'Postpone the payment reminder until tomorrow',
  };
  const details =
    command.action === 'save'
      ? [
          command.day ?? 'Current or suggested day',
          command.time ?? 'Current time or 09:00',
          command.timeZone ?? 'This computer’s time zone',
          command.repeat ?? 'Current repeat setting or monthly',
        ]
      : [];
  const answer = await client.elicitInput(
    {
      mode: 'form',
      message: [`${prompts[command.action]} for debt ${command.accountId}?`, ...details].join('\n'),
      requestedSchema: { type: 'object', properties: {} },
    },
    { relatedRequestId: request.requestId, signal: request.signal, timeout: 5 * 60_000 },
  );

  request.signal.throwIfAborted();

  return answer.action;
}
