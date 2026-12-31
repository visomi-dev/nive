import { paymentReferenceSchema, paymentReminderSchema, paymentScheduleSchema } from '@visomi-stack/shared-db';
import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { commonErrors, cookieSecurity, csrfSecurity, emptyBody, mutationDescription } from '../auth/shared/contracts';

const path = '/notifications/payment-reminders';
const params = z.strictObject({ reference: paymentReferenceSchema });
const reminderResponse = {
  ...commonErrors,
  200: {
    description: 'Current payment reminder.',
    content: { 'application/json': { schema: paymentReminderSchema } },
  },
};
const tags = ['notifications'];
const mutation = { tags, security: csrfSecurity, description: mutationDescription };
const noContent = { ...commonErrors, 204: { description: 'Request completed.' } };

export const paymentContracts = {
  list: defineRoute({
    method: 'get',
    path,
    operationId: 'notifications_listPaymentReminders',
    summary: 'List payment reminders for this account',
    tags,
    security: cookieSecurity,
    request: z.object({}),
    responses: {
      ...commonErrors,
      200: {
        description: 'The signed-in account’s reminders.',
        content: { 'application/json': { schema: z.array(paymentReminderSchema) } },
      },
    },
  }),
  save: defineRoute({
    ...mutation,
    method: 'put',
    path: `${path}/:reference`,
    operationId: 'notifications_savePaymentReminder',
    summary: 'Create or replace a payment reminder',
    request: z.object({ params, body: paymentScheduleSchema }),
    responses: { ...reminderResponse, 409: { ...commonErrors[400], description: 'Reminder limit reached.' } },
  }),
  remove: defineRoute({
    ...mutation,
    method: 'delete',
    path: `${path}/:reference`,
    operationId: 'notifications_removePaymentReminder',
    summary: 'Remove a payment reminder',
    request: z.object({ params }),
    responses: noContent,
  }),
  paid: defineRoute({
    ...mutation,
    method: 'post',
    path: `${path}/:reference/paid`,
    operationId: 'notifications_skipPaymentReminder',
    summary: 'Dismiss the current payment reminder occurrence',
    request: z.object({ params, body: emptyBody }),
    responses: { ...reminderResponse, 204: noContent[204] },
  }),
  tomorrow: defineRoute({
    ...mutation,
    method: 'post',
    path: `${path}/:reference/tomorrow`,
    operationId: 'notifications_postponePaymentReminder',
    summary: 'Postpone the current payment reminder occurrence until tomorrow',
    request: z.object({ params, body: emptyBody }),
    responses: reminderResponse,
  }),
};
