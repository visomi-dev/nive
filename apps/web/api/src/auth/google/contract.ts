import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { changeVerifierSchema, proofBody, proofField } from '../change-proof/reference';
import { authenticationOptionsDto, authenticationResponseSchema } from '../passkeys/contract';
import { loginPasswordSchema } from '../password/schema';
import {
  commonErrors,
  csrfSecurity,
  factorPendingSchema,
  factorSchema,
  flowBody,
  identifierSchema,
  identityParams,
  mutationDescription,
  notifiedSessionSchema,
  pendingSchema,
  sessionSchema,
  validationErrors,
  verificationBody,
} from '../shared/contracts';

function defaultIntent(value: 'login' | 'link' | 'reauth' | null | undefined) {
  return value ?? 'login';
}

const accountPending = pendingSchema.extend({
  factor: z.literal('account'),
  methods: z.object({ passkey: z.boolean(), password: z.boolean() }),
});
const operation = { operationId: identifierSchema };

export const googlePasskeyOptionsDto = authenticationOptionsDto.extend(operation);
const launchRef = z.templateLiteral([identifierSchema, '.', changeVerifierSchema]);

function accountMutation<S extends z.ZodType>(path: string, body: S, summary: string, schema: z.ZodType, status = 200) {
  return defineRoute({
    validationErrors,
    method: 'post',
    path: `/google/account/${path}`,
    operationId: `google_account_${path.replaceAll('/', '_')}`,
    tags: ['google'],
    summary,
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({ body }),
    responses: { ...commonErrors, [status]: { description: summary, content: { 'application/json': { schema } } } },
  });
}

export const googleAccountContracts = {
  cancel: accountMutation(
    'cancel',
    flowBody,
    'Cancel Google account confirmation',
    z.object({ cancelled: z.literal(true) }),
  ),
  passwordStart: accountMutation(
    'password/start',
    flowBody.extend({ password: loginPasswordSchema }),
    'Verify the existing password and require its second factor',
    factorPendingSchema,
    202,
  ),
  passwordVerify: accountMutation(
    'password/verify',
    flowBody.extend({ factor: factorSchema }),
    'Verify the password second factor and finish Google sign-in',
    sessionSchema,
  ),
  passkeyStart: accountMutation(
    'passkey/start',
    flowBody.extend({ verifier: changeVerifierSchema }),
    'Start a browser-bound Google account passkey confirmation',
    z.object({ launchRef }),
  ),
  passkeyOptions: accountMutation(
    'vault/options',
    z.union([z.strictObject({ launchRef }), z.strictObject(operation)]),
    'Issue a Vault-only assertion for the existing account',
    googlePasskeyOptionsDto,
  ),
  passkeyAssert: accountMutation(
    'vault/verify',
    z.strictObject({ ...operation, challengeId: identifierSchema, response: authenticationResponseSchema }),
    'Verify the Vault assertion and return a short-lived completion proof',
    z.object({ completion: changeVerifierSchema }),
  ),
  passkeyComplete: accountMutation(
    'passkey/complete',
    flowBody.extend({ verifier: changeVerifierSchema, completion: changeVerifierSchema }),
    'Finish Google sign-in in the originating browser session',
    sessionSchema,
  ),
};

export type GoogleAccountBody<K extends keyof typeof googleAccountContracts> = z.output<
  (typeof googleAccountContracts)[K]['request']
>['body'];

export const googleContracts = {
  startGoogle: defineRoute({
    validationErrors,
    method: 'post',
    path: '/google/start',
    operationId: 'google_startGoogle',
    summary: 'Start Google authentication',
    tags: ['google'],
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({
      body: z.strictObject({
        requireEmail: z.boolean().optional(),
        entry: z.enum(['sign-up', 'sign-in', 'other-sign-up', 'other-sign-in']).optional(),
        returnTo: z.string().max(2048).optional(),
        ...proofField,
        intent: z.enum(['login', 'link', 'reauth'], { error: 'intent_invalid' }).nullish().transform(defaultIntent),
      }),
    }),
    responses: {
      ...commonErrors,
      201: {
        description: 'Google authorization URL for a session-bound attempt.',
        content: { 'application/json': { schema: z.object({ authorizationUrl: z.url() }) } },
      },
    },
  }),
  pendingGoogle: defineRoute({
    validationErrors,
    method: 'post',
    path: '/google/pending',
    operationId: 'google_pendingGoogle',
    summary: 'Read the pending Google verification in this session',
    tags: ['google'],
    security: csrfSecurity,
    request: z.object({ body: z.strictObject({}) }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Google verification status.',
        content: {
          'application/json': {
            schema: z.object({
              pending: z.union([pendingSchema.extend({ factor: z.literal('email') }), accountPending]).nullable(),
            }),
          },
        },
      },
    },
  }),
  verifyGoogleEmail: defineRoute({
    validationErrors,
    method: 'post',
    path: '/google/email/verify',
    operationId: 'google_verifyGoogleEmail',
    summary: 'Verify an external Google email',
    tags: ['google'],
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({ body: verificationBody }),
    responses: {
      ...commonErrors,
      200: {
        description: 'External Google email proved and session established.',
        content: { 'application/json': { schema: sessionSchema } },
      },
      202: {
        description: 'External Google email proved. Confirm with the existing account before linking.',
        content: { 'application/json': { schema: accountPending } },
      },
    },
  }),
  unlinkGoogle: defineRoute({
    validationErrors,
    method: 'delete',
    path: '/google/:id',
    operationId: 'google_unlinkGoogle',
    summary: 'Unlink Google',
    tags: ['google'],
    description: mutationDescription,
    security: csrfSecurity,
    request: z.object({ params: identityParams, body: proofBody }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Provider removed after account-change proof.',
        content: { 'application/json': { schema: notifiedSessionSchema } },
      },
      204: { description: 'Current Google-authenticated session ended.' },
    },
  }),
};

export type StartGoogleInput = z.output<typeof googleContracts.startGoogle.request>;
export type VerifyGoogleEmailInput = z.output<typeof googleContracts.verifyGoogleEmail.request>;
export type UnlinkGoogleInput = z.output<typeof googleContracts.unlinkGoogle.request>;
