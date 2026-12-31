import { InvalidFinanceInput } from './finance-errors';
import type { PaymentReminderCommand, PaymentReminderReply } from './payment-reminder-protocol';

export type CallPaymentReminder = (
  directory: string,
  command: PaymentReminderCommand,
  signal: AbortSignal,
) => Promise<PaymentReminderReply | { status: string }>;

export async function callPaymentReminder(
  invoke: CallPaymentReminder,
  directory: string,
  command: PaymentReminderCommand,
  signal: AbortSignal,
): Promise<PaymentReminderReply> {
  const result = await invoke(directory, command, signal).catch((error: unknown) => {
    if (error instanceof InvalidFinanceInput && (error.field === 'kind' || error.field === 'input')) {
      throw new Error('payment_reminders_agent_upgrade');
    }

    throw error;
  });

  if (result.status !== 'payment-reminders' || !('action' in result) || result.action !== command.command.action) {
    throw new Error('payment_reminders_agent_upgrade');
  }

  return result;
}
