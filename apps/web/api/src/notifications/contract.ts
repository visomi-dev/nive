import { pushEndpoint } from '@nive/backend-notifications';
import { defineRoute } from '@visomi-stack/web-backend-shared';
import { vaultProductSchema } from '@visomi-stack/shared-db';
import { z } from 'zod';

import { commonErrors, cookieSecurity, csrfSecurity, emptyBody, mutationDescription } from '../auth/shared/contracts';

const path = '/notifications/push';
const endpoint = z
  .url()
  .max(2048)
  .refine((value) => Boolean(pushEndpoint(value)), 'Invalid push endpoint.');
const locale = z.enum(['en', 'es']);
const subscription = z.strictObject({
  endpoint,
  keys: z.strictObject({
    p256dh: z.string().regex(/^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/),
  }),
  locale,
  vaultDeviceId: z.uuid().optional(),
  vaultProduct: vaultProductSchema.optional(),
});

export type PushRegistration = z.output<typeof subscription>;

const mutation = {
  tags: ['notifications'],
  description: mutationDescription,
  security: csrfSecurity,
};
const noContent = { ...commonErrors, 204: { description: 'Request completed.' } };

export const pushContracts = {
  status: defineRoute({
    method: 'get',
    path,
    operationId: 'notifications_readPush',
    summary: 'Read push settings for this browser session',
    tags: ['notifications'],
    security: cookieSecurity,
    request: z.object({}),
    responses: {
      ...commonErrors,
      200: {
        description: 'Public application key and this session’s subscription.',
        content: {
          'application/json': {
            schema: z.object({
              publicKey: z.string().nullable(),
              subscription: z.object({ endpoint: z.string(), locale }).nullable(),
              paymentReminders: z.literal(true).optional(),
            }),
          },
        },
      },
    },
  }),
  register: defineRoute({
    ...mutation,
    method: 'put',
    path,
    operationId: 'notifications_registerPush',
    summary: 'Register this browser session for push',
    request: z.object({ body: subscription }),
    responses: noContent,
  }),
  remove: defineRoute({
    ...mutation,
    method: 'delete',
    path,
    operationId: 'notifications_removePush',
    summary: 'Remove push for this browser session',
    request: z.object({}),
    responses: noContent,
  }),
  test: defineRoute({
    ...mutation,
    method: 'post',
    path: `${path}/test`,
    operationId: 'notifications_testPush',
    summary: 'Send a test notice to this browser session',
    request: z.object({ body: emptyBody }),
    responses: {
      ...noContent,
      410: { ...commonErrors[404], description: 'The push service no longer accepts this subscription.' },
    },
  }),
};
