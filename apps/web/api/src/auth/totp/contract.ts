import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { proofBody } from '../change-proof/reference';
import {
  codeSchema,
  commonErrors,
  csrfSecurity,
  identifierSchema,
  mutationDescription,
  notifiedSessionSchema,
  sessionSchema,
  validationErrors,
} from '../shared/contracts';

export const totpContracts = {
  setupTotp: defineRoute({
    validationErrors,
    method: 'post',
    path: '/totp/setup',
    operationId: 'totp_setupTotp',
    summary: 'Prepare TOTP enrollment',
    tags: ['totp'],
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({ body: proofBody }),
    responses: {
      ...commonErrors,
      201: {
        description: 'Pending enrollment; dedicated encryption key and account-change proof required.',
        content: {
          'application/json': {
            schema: z.object({ enrollmentId: identifierSchema, secret: z.string(), uri: z.string() }),
          },
        },
      },
    },
  }),
  confirmTotp: defineRoute({
    validationErrors,
    method: 'post',
    path: '/totp/confirm',
    operationId: 'totp_confirmTotp',
    summary: 'Confirm TOTP enrollment',
    tags: ['totp'],
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({ body: z.strictObject({ enrollmentId: identifierSchema, code: codeSchema }) }),
    responses: {
      ...commonErrors,
      200: {
        description: 'TOTP activated; ten backup codes shown once.',
        content: {
          'application/json': {
            schema: notifiedSessionSchema.extend({ recoveryCodes: z.array(z.string()).length(10) }),
          },
        },
      },
    },
  }),
  removeTotp: defineRoute({
    validationErrors,
    method: 'delete',
    path: '/totp',
    operationId: 'totp_removeTotp',
    summary: 'Disable TOTP',
    tags: ['totp'],
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({ body: proofBody }),
    responses: {
      ...commonErrors,
      200: {
        description: 'TOTP and backup codes disabled after account-change proof.',
        content: { 'application/json': { schema: notifiedSessionSchema } },
      },
    },
  }),
  regenerateRecoveryCodes: defineRoute({
    validationErrors,
    method: 'post',
    path: '/recovery-codes/regenerate',
    operationId: 'totp_regenerateRecoveryCodes',
    summary: 'Replace backup codes',
    tags: ['totp'],
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({ body: proofBody }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Ten new backup codes replace the previous set.',
        content: {
          'application/json': { schema: sessionSchema.extend({ recoveryCodes: z.array(z.string()).length(10) }) },
        },
      },
    },
  }),
};

export type ConfirmTotpInput = z.output<typeof totpContracts.confirmTotp.request>;

export type SetupTotpInput = z.output<typeof totpContracts.setupTotp.request>;
export type RemoveTotpInput = z.output<typeof totpContracts.removeTotp.request>;
export type RegenerateRecoveryCodesInput = z.output<typeof totpContracts.regenerateRecoveryCodes.request>;
