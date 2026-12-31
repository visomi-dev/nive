import { suggestedPaymentDate, type Ledger } from '@nive/finance';
import {
  runtimePaymentBody,
  runtimePaymentPath,
  runtimePaymentResponseSchema,
  runtimePaymentVersion,
  type MembershipHead,
  type PaymentSchedule,
  type RuntimePaymentCommand,
} from '@visomi-stack/shared-db';
import { signSyncRequest } from '@visomi-stack/web-frontend-db';

import {
  remindersOffMessage,
  type PaymentReminderCommand,
  type PaymentReminderReply,
} from './payment-reminder-protocol';
import type { RuntimeCustody } from './vault-custody';
import { vaultPath, VaultHttpError, type VaultHttp } from './vault-http';

type ReminderResponse = ReturnType<typeof runtimePaymentResponseSchema.parse>;
type ReminderRequest = (command: RuntimePaymentCommand) => Promise<ReminderResponse>;
type ReminderSave = Extract<PaymentReminderCommand['command'], { action: 'save' }>;

const noNotificationsMessage =
  'No device on your account can receive reminders. Turn on notifications in Nive in a browser.';

const reminderErrors = new Set([
  'payment_reminders_unavailable',
  'payment_reminder_past',
  'payment_reminder_limit',
  'payment_reminder_missing',
]);

export function requestPaymentReminder(
  api: VaultHttp,
  custody: RuntimeCustody,
  head: MembershipHead,
  signal: AbortSignal,
) {
  return async (command: RuntimePaymentCommand) => {
    const version = runtimePaymentVersion;
    const authorization = await signSyncRequest(
      { crypto, binding: { ...custody.binding, key: head.key }, custody: custody.device },
      head.pin.epoch,
      runtimePaymentBody(version, command, api.csrf),
      () => signal.throwIfAborted(),
    );
    const response = await api
      .request(`${vaultPath(head.key)}${runtimePaymentPath}`, signal, { version, command, authorization })
      .catch((error: unknown) => {
        if (error instanceof VaultHttpError) {
          if (error.code && reminderErrors.has(error.code)) {
            throw new Error(error.code);
          }

          if (error.status === 404) {
            throw new Error('payment_reminders_server_upgrade');
          }

          if (error.code === 'scope_access_denied') {
            throw new Error('payment_reminders_write_access');
          }
        }

        throw error;
      });

    return runtimePaymentResponseSchema.parse(response);
  };
}

export async function runPaymentReminder(
  command: PaymentReminderCommand['command'],
  ledger: Ledger | undefined,
  request: ReminderRequest,
  now = new Date(),
): Promise<PaymentReminderReply> {
  const { action } = command;
  const accounts = new Map(ledger?.accounts.map((account) => [account.id, account]));
  const response = await (async () => {
    if (command.action === 'list') {
      return request({ action: 'list' });
    }

    const reference = command.accountId;
    const account = accounts.get(reference);

    if (command.action === 'remove') {
      return request({ action: 'remove', reference });
    }

    if (account?.profile?.kind !== 'debt' || account.archived) {
      throw new Error('payment_reminder_ineligible');
    }

    if (command.action !== 'save') {
      return request({ action: command.action, reference });
    }

    let current: ReminderResponse['reminders'][number] | undefined;

    if (!command.day || !command.time || !command.repeat) {
      const existing = await request({ action: 'list' });

      if (!existing.enabled) {
        throw new Error('payment_reminders_unavailable');
      }

      current = existing.reminders.find((reminder) => reminder.reference === reference);
    }

    const schedule = reminderSchedule(command, current, account.profile.paymentDay, now);

    return request({ action: 'save', reference, schedule });
  })();

  const { enabled, hasNotifications } = response;
  const warnings = [...(enabled ? [] : [remindersOffMessage]), ...(hasNotifications ? [] : [noNotificationsMessage])];

  return {
    status: 'payment-reminders',
    action,
    enabled,
    hasNotifications,
    reminders: response.reminders.map(({ reference, ...schedule }) => ({
      ...schedule,
      accountId: reference,
      accountName: accounts.get(reference)?.name ?? null,
    })),
    message: paymentReminderMessage(action, response.reviewed),
    warnings,
  };
}

function reminderSchedule(
  command: ReminderSave,
  current: ReminderResponse['reminders'][number] | undefined,
  paymentDay: number,
  now: Date,
): PaymentSchedule {
  const timeZone = command.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const localTime = command.time ?? current?.localTime ?? '09:00';
  const localDate = command.day ?? (current?.nextSendAt ? current.localDate : undefined);

  return {
    localDate: localDate ?? suggestedPaymentDate(paymentDay, now, timeZone, localTime),
    localTime,
    timeZone,
    repeat: command.repeat === 'once' ? 'none' : (command.repeat ?? current?.repeat ?? 'monthly'),
  };
}

function paymentReminderMessage(action: PaymentReminderReply['action'], reviewed?: boolean) {
  const noReview = 'This reminder has no payment to review.';

  switch (action) {
    case 'save':
      return 'Reminder saved.';
    case 'remove':
      return 'Reminder removed.';
    case 'paid':
      return `${reviewed ? 'We updated your reminder.' : noReview} No movement was recorded.`;
    case 'tomorrow':
      return reviewed ? 'Your reminder is set for tomorrow.' : noReview;
    default:
      return undefined;
  }
}
