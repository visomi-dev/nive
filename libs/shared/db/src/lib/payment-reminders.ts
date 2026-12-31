import { z } from 'zod';

import { deviceActionSchema } from './device-contract';

export const paymentReferenceSchema = z
  .string()
  .length(36)
  .regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);

export function validPaymentZone(zone: string): boolean {
  if (!/^[a-z][a-z0-9_+.-]*(\/[a-z0-9_+.-]+)*$/i.test(zone)) {
    return false;
  }

  try {
    Intl.DateTimeFormat('en', { timeZone: zone });

    return true;
  } catch {
    return false;
  }
}

export const paymentScheduleSchema = z.strictObject({
  localDate: z.iso.date().refine((date) => date >= '0001-01-02' && date < '9999-01-01'),
  localTime: z
    .string()
    .length(5)
    .regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
  timeZone: z.string().max(64).refine(validPaymentZone),
  repeat: z.enum(['none', 'monthly']),
});

export const paymentReminderSchema = paymentScheduleSchema.extend({
  reference: paymentReferenceSchema,
  originalDay: z.number().int().min(1).max(31),
  nextSendAt: z.iso.datetime().nullable(),
  awaitingReview: z.boolean(),
});

export const runtimePaymentPath = '/payment-reminders';
export const runtimePaymentRoute = `/tenants/:tenantId/scopes/:scopeId/domains/private-resources${runtimePaymentPath}`;
export const paymentReminderLimit = 100;
export const runtimePaymentVersion = 1;
const versionSchema = z.literal(runtimePaymentVersion);
const commandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('save'), reference: paymentReferenceSchema, schedule: paymentScheduleSchema }),
  z.strictObject({ action: z.enum(['remove', 'paid', 'tomorrow']), reference: paymentReferenceSchema }),
]);

export const runtimePaymentRequestSchema = z.strictObject({
  version: versionSchema,
  command: commandSchema,
  authorization: deviceActionSchema,
});

export const runtimePaymentResponseSchema = z.strictObject({
  version: versionSchema,
  enabled: z.boolean(),
  hasNotifications: z.boolean(),
  reviewed: z.boolean().optional(),
  reminders: z.array(paymentReminderSchema).max(paymentReminderLimit),
});

export type PaymentSchedule = z.infer<typeof paymentScheduleSchema>;
export type RuntimePaymentCommand = z.infer<typeof commandSchema>;

export function runtimePaymentBody(version: number, command: RuntimePaymentCommand, csrf = '') {
  const reference = 'reference' in command ? command.reference : null;
  const schedule = command.action === 'save' ? command.schedule : null;

  return [
    'payment-reminders',
    version,
    csrf,
    command.action,
    reference,
    schedule && [schedule.localDate, schedule.localTime, schedule.timeZone, schedule.repeat],
  ];
}
