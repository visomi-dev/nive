import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { emailSchema } from '../email/schema';
import { commonErrors, cookieSecurity, expirySchema, identifierSchema, pendingSchema } from '../shared/contracts';

import { passkeyRequest, passkeysContracts, replacementAssertionDto } from './contract';

const operation = { operationId: identifierSchema };
const recoveryCode = z.string().regex(/^[0-9]{6}$/);

export const recoveredPasskeyDto = z.strictObject({ ...operation, csrfToken: z.string(), expiresAt: expirySchema });
export const resumedPasskeyDto = recoveredPasskeyDto.extend({ assertion: replacementAssertionDto.optional() });

export const passkeyRecoveryContracts = {
  resume: defineRoute({
    ...passkeysContracts.registrationOptions,
    path: '/passkeys/recovery/resume',
    operationId: 'passkeys_recovery_resume',
    summary: 'Resume the replacement bound to the restricted Vault cookie',
    security: cookieSecurity,
    request: passkeyRequest({}),
    responses: {
      ...commonErrors,
      200: { description: 'Restricted replacement.', content: { 'application/json': { schema: resumedPasskeyDto } } },
      204: { description: 'No restricted replacement.' },
    },
  }),
  request: defineRoute({
    ...passkeysContracts.registrationOptions,
    path: '/passkeys/recovery/request',
    operationId: 'passkeys_recovery_request',
    summary: 'Request an email code for passkey recovery',
    request: passkeyRequest({ body: z.strictObject({ email: emailSchema }) }),
    responses: {
      ...commonErrors,
      202: { description: 'Recovery request accepted.', content: { 'application/json': { schema: pendingSchema } } },
    },
  }),
  verify: defineRoute({
    ...passkeysContracts.registrationOptions,
    path: '/passkeys/recovery/verify',
    operationId: 'passkeys_recovery_verify',
    summary: 'Prove recovery authority and rotate to a restricted session',
    request: passkeyRequest({
      body: z.strictObject({
        flowId: identifierSchema,
        code: recoveryCode,
        factor: z
          .discriminatedUnion('kind', [
            z.strictObject({ kind: z.literal('totp'), code: recoveryCode }),
            z.strictObject({ kind: z.literal('recovery_code'), code: z.string().min(1).max(128) }),
          ])
          .optional(),
      }),
    }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Restricted passkey replacement session.',
        content: { 'application/json': { schema: recoveredPasskeyDto } },
      },
    },
  }),
};

export type PasskeyRecoveryBody<K extends keyof typeof passkeyRecoveryContracts> = z.output<
  (typeof passkeyRecoveryContracts)[K]['request']
>;
