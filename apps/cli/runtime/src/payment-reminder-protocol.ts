import { paymentReferenceSchema, paymentReminderSchema, paymentScheduleSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

export const remindersOffMessage = 'Payment reminders are turned off on the server.';

export const paymentReminderInputs = {
  list: z.strictObject({}),
  save: z.strictObject({
    accountId: paymentReferenceSchema,
    day: paymentScheduleSchema.shape.localDate.optional(),
    time: paymentScheduleSchema.shape.localTime.optional(),
    timeZone: paymentScheduleSchema.shape.timeZone.optional(),
    repeat: z.enum(['once', 'monthly']).optional(),
  }),
  remove: z.strictObject({ accountId: paymentReferenceSchema }),
  paid: z.strictObject({ accountId: paymentReferenceSchema }),
  tomorrow: z.strictObject({ accountId: paymentReferenceSchema }),
};

export const paymentReminderCommand = z.strictObject({
  kind: z.literal('payment-reminders'),
  command: z.discriminatedUnion('action', [
    paymentReminderInputs.list.extend({ action: z.literal('list') }),
    paymentReminderInputs.save.extend({ action: z.literal('save') }),
    paymentReminderInputs.remove.extend({ action: z.enum(['remove', 'paid', 'tomorrow']) }),
  ]),
});

export const paymentReminderReply = z.strictObject({
  status: z.literal('payment-reminders'),
  action: z.enum(['list', 'save', 'remove', 'paid', 'tomorrow']),
  enabled: z.boolean(),
  hasNotifications: z.boolean(),
  reminders: z.array(
    paymentReminderSchema.omit({ reference: true }).extend({
      accountId: paymentReferenceSchema,
      accountName: z.string().nullable(),
    }),
  ),
  message: z.string().optional(),
  warnings: z.array(z.string()),
});

export type PaymentReminderCommand = z.infer<typeof paymentReminderCommand>;
export type PaymentReminderReply = z.infer<typeof paymentReminderReply>;
