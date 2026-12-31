import { parseArgs } from 'node:util';

import { safeTerminalText } from '@nive/finance';

import { financeFailure, financeInput, InvalidFinanceInput } from './finance-errors';
import { callPaymentReminder } from './payment-reminder-client';
import { paymentReminderCommand, type PaymentReminderReply } from './payment-reminder-protocol';
import { runtimeErrorOutcome, runtimeResultOutcome } from './runtime-telemetry';
import { reportCliBatchNotice } from './vault-cli';
import { callVault, ReportedBatchNotice } from './vault-socket';

import type { RuntimeOutcome } from '@visomi-stack/web-shared-observability';

export const paymentReminderUsage = [
  'nive reminders [list] [--json]',
  'nive reminders save --account <id> [--day YYYY-MM-DD] [--time HH:mm] [--time-zone <IANA zone>] [--repeat once|monthly] [--json]',
  'nive reminders remove|paid|tomorrow --account <id> [--json]',
].join('\n');

export function parsePaymentReminderArgs(args: string[]) {
  const hasAction = args[0] && !args[0].startsWith('-');
  const action = hasAction ? args[0] : 'list';

  if (!['list', 'save', 'remove', 'paid', 'tomorrow'].includes(action)) {
    throw new InvalidFinanceInput('command');
  }

  const stringFlag = { type: 'string' } as const;
  const options = {
    json: { type: 'boolean' as const },
    ...(action !== 'list' && { account: stringFlag }),
    ...(action === 'save' && { day: stringFlag, time: stringFlag, 'time-zone': stringFlag, repeat: stringFlag }),
  };
  const values = (() => {
    try {
      return parseArgs({ args: hasAction ? args.slice(1) : args, options }).values;
    } catch {
      throw new InvalidFinanceInput('arguments');
    }
  })();
  const fields =
    action === 'save'
      ? { day: values.day, time: values.time, timeZone: values['time-zone'], repeat: values.repeat }
      : {};

  return {
    json: values.json === true,
    input: financeInput(paymentReminderCommand, {
      kind: 'payment-reminders',
      command: { action, ...(action === 'list' ? {} : { accountId: values.account }), ...fields },
    }),
  };
}

export function formatPaymentReminderResult(result: PaymentReminderReply) {
  const reminders = result.reminders.map((reminder) => {
    const name = reminder.accountName ? safeTerminalText(reminder.accountName) : 'Debt unavailable in this vault';
    const repeat = reminder.repeat === 'monthly' ? `Monthly on day ${reminder.originalDay}` : 'Once';
    const next = reminder.nextSendAt
      ? new Intl.DateTimeFormat(undefined, {
          timeZone: reminder.timeZone,
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(new Date(reminder.nextSendAt))
      : undefined;

    return [
      reminder.accountId,
      name,
      repeat,
      next && `${next} (${reminder.timeZone})`,
      reminder.awaitingReview && 'Payment to review',
    ]
      .filter(Boolean)
      .join(' · ');
  });

  return [
    ...result.warnings,
    result.message,
    ...reminders,
    result.action === 'list' && !reminders.length && 'No payment reminders saved.',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function runPaymentReminderCommand(
  args: string[],
  directory: string,
  signal: AbortSignal,
  finish?: (outcome: RuntimeOutcome) => void,
) {
  const json = args.includes('--json');

  try {
    const parsed = parsePaymentReminderArgs(args);
    const result = await callPaymentReminder(
      (path, input, lifetime) => callVault(path, input, lifetime, undefined, reportCliBatchNotice(json)),
      directory,
      parsed.input,
      signal,
    );

    process.stdout.write(`${parsed.json ? JSON.stringify(result) : formatPaymentReminderResult(result)}\n`);
    finish?.(runtimeResultOutcome(result, signal));

    return 0;
  } catch (error) {
    const result = financeFailure(error);

    finish?.(runtimeErrorOutcome(result.error, signal));

    if (json) {
      process.stdout.write(`${JSON.stringify({ status: 'error', ...result })}\n`);
    } else if (!(error instanceof ReportedBatchNotice)) {
      process.stderr.write(`${result.message}\n`);

      if (error instanceof InvalidFinanceInput && error.field === 'command') {
        process.stderr.write(`${paymentReminderUsage}\n`);
      }
    }

    return signal.aborted ? 130 : 1;
  }
}
