import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { emailSchema } from '../email/schema';
import { authenticationResponseSchema, passkeyRequest, replacementAssertionDto } from '../passkeys/contract';
import { commonErrors, csrfSecurity, expirySchema, identifierSchema, validationErrors } from '../shared/contracts';

export const changeIntent = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('change-email'), target: emailSchema }),
  z.strictObject({
    action: z.enum([
      'setup-totp',
      'remove-totp',
      'regenerate-recovery-codes',
      'add-password',
      'change-password',
      'remove-password',
      'link-google',
      'close-other-sessions',
    ]),
  }),
  z.strictObject({
    action: z.enum(['unlink-google', 'remove-passkey']),
    target: identifierSchema,
  }),
  z.strictObject({ action: z.literal('close-session'), target: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({
    action: z.literal('approve-device'),
    target: z.strictObject({
      requestId: identifierSchema,
      kind: z.enum(['browser', 'local-agent']),
    }),
  }),
]);

export type ChangeIntent = z.output<typeof changeIntent>;

const destinations: Record<ChangeIntent['action'], string> = {
  'change-email': '/account',
  'setup-totp': '/security/totp',
  'remove-totp': '/security/totp',
  'regenerate-recovery-codes': '/security/recovery-codes',
  'add-password': '/security/password',
  'change-password': '/security/password',
  'remove-password': '/security/password',
  'link-google': '/auth/google/link',
  'unlink-google': '/security/google',
  'remove-passkey': '/vault/passkeys',
  'approve-device': '/security/devices/review',
  'close-session': '/security/sessions',
  'close-other-sessions': '/security/sessions',
};

export function changeSettings(action: string, locale: 'en' | 'es') {
  if (!Object.hasOwn(destinations, action)) {
    return undefined;
  }

  return `/${locale}${destinations[action as ChangeIntent['action']]}`;
}

export function changeTarget(intent: ChangeIntent) {
  if (intent.action === 'approve-device') {
    return `${intent.target.kind}:${intent.target.requestId}`;
  }

  return 'target' in intent ? intent.target : '';
}

const operation = { operationId: identifierSchema };
const verifier = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const proofRef = z.strictObject({ ...operation, verifier });
const launchRef: z.ZodType<string> = z.templateLiteral([z.uuidv4(), '.', z.uuidv4()]);
const launch = z.strictObject({ launchRef });
const expiry = { expiresAt: expirySchema };
const started = z.object({ ...operation, ...expiry, launchRef: launchRef.optional(), launchUrl: z.url().optional() });

export type ChangeProofStarted = z.output<typeof started>;
export const changeProofOptionsDto = replacementAssertionDto.extend(operation);

function mutation<S extends z.ZodType>(path: string, body: S, summary: string, output: z.ZodType) {
  return defineRoute({
    ...validationErrors,
    method: 'post',
    path: `/change-proof/${path}`,
    operationId: `changeProof_${path.replaceAll('/', '_')}`,
    tags: ['account security'],
    summary,
    security: csrfSecurity,
    request: passkeyRequest({ body }),
    responses: {
      ...commonErrors,
      200: { description: summary, content: { 'application/json': { schema: output } } },
    },
  });
}

export const changeProofContracts = {
  start: mutation(
    'start',
    proofRef.omit({ operationId: true }).extend({
      intent: changeIntent,
      method: z.enum(['passkey', 'email', 'totp']),
    }),
    'Start account-change proof',
    started,
  ),
  verify: mutation(
    'verify',
    proofRef
      .extend({
        code: z
          .string()
          .regex(/^[0-9]{6}$/)
          .optional(),
        completion: verifier.optional(),
      })
      .refine(({ code, completion }) => !code || !completion),
    'Verify or resume account-change proof',
    z.object(expiry),
  ),
  cancel: mutation('cancel', proofRef, 'Cancel account-change proof', z.object({ cancelled: z.literal(true) })),
  launch: mutation(
    'vault/launch',
    launch,
    'Inspect the account-change passkey launch',
    z.object({ ...operation, action: z.string(), returnTo: z.url() }),
  ),
  options: mutation(
    'vault/options',
    z.union([launch, z.strictObject(operation)]),
    'Issue the Vault-only account-change assertion',
    changeProofOptionsDto,
  ),
  assertion: mutation(
    'vault/verify',
    z.strictObject({ ...operation, challengeId: identifierSchema, response: authenticationResponseSchema }),
    'Verify the Vault-only account-change assertion',
    z.object({ ...expiry, returnTo: z.url() }),
  ),
};

export type ChangeProofBody<K extends keyof typeof changeProofContracts> = z.output<
  (typeof changeProofContracts)[K]['request']
>['body'];
