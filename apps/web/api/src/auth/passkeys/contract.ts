import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';

import { emailSchema } from '../email/schema';
import {
  commonErrors,
  cookieSecurity,
  csrfSecurity,
  emptyBody,
  expirySchema,
  factorPendingSchema,
  factorSchema,
  identifierSchema,
  mutationDescription,
  sessionSchema,
  validationErrors,
} from '../shared/contracts';

const labelSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((value) => value.trim().length > 0)
  .transform((value) => value.trim());

function base64url(maxBytes: number) {
  return z
    .base64url()
    .min(1)
    .max(Math.ceil((maxBytes * 4) / 3))
    .refine((value) => {
      const bytes = Buffer.from(value, 'base64url');

      return bytes.length <= maxBytes && bytes.toString('base64url') === value;
    });
}

const credentialIdSchema = base64url(1023);
const credentialFields = {
  id: credentialIdSchema,
  rawId: credentialIdSchema,
  type: z.literal('public-key'),
};
const matchingId = ({ id, rawId }: { id: string; rawId: string }) => id === rawId;
const transportsSchema = z.array(z.enum(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'])).max(7);

export const registrationResponseSchema = z
  .strictObject({
    ...credentialFields,
    response: z.strictObject({
      clientDataJSON: base64url(4096),
      attestationObject: base64url(16384),
      transports: transportsSchema.optional(),
    }),
  })
  .refine(matchingId);

export const authenticationResponseSchema = z
  .strictObject({
    ...credentialFields,
    response: z.strictObject({
      clientDataJSON: base64url(4096),
      authenticatorData: base64url(4096),
      // Registration can offer ML-DSA-44, which produces a 2,420-byte signature.
      signature: base64url(2420),
      userHandle: base64url(64).optional(),
    }),
  })
  .refine(matchingId);

const descriptor = z.object({
  id: credentialIdSchema,
  type: z.literal('public-key'),
  transports: transportsSchema.optional(),
});
const timeout = z.number().int().positive().max(180_000).optional();
const verification = z.literal('required');
const authenticationOptionsSchema = z.object({
  challenge: base64url(64),
  rpId: z.string().max(253),
  timeout,
  userVerification: verification,
  allowCredentials: z.array(descriptor).max(64).optional(),
});
const registrationOptionsSchema = z.object({
  challenge: base64url(64),
  rp: z.object({ id: z.string().max(253), name: z.string().max(64) }),
  user: z.object({ id: base64url(64), name: z.string().max(254), displayName: z.string().max(254) }),
  pubKeyCredParams: z.array(z.object({ type: z.literal('public-key'), alg: z.number().int() })).max(16),
  timeout,
  attestation: z.literal('none'),
  authenticatorSelection: z.object({
    residentKey: verification,
    requireResidentKey: z.literal(true).optional(),
    userVerification: verification,
  }),
  excludeCredentials: z.array(descriptor).max(64).optional(),
});

// Parsing with these DTOs projects options at every level before they reach the wire.
export const registrationOptionsDto = z.object({ challengeId: identifierSchema, options: registrationOptionsSchema });
export const authenticationOptionsDto = z.object({
  challengeId: identifierSchema,
  options: authenticationOptionsSchema,
});
export const vaultAuthenticationOptionsDto = authenticationOptionsDto.extend({
  combinedCredentialIds: z.array(credentialIdSchema).max(64).optional(),
});

export function passkeyRequest<const Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object({ body: emptyBody.optional(), params: emptyBody, query: emptyBody }).extend(shape);
}

const identityParams = z.strictObject({ id: identifierSchema });

const credentialSchema = z.object({
  id: identifierSchema,
  credentialId: credentialIdSchema.optional(),
  combined: z.literal(true).optional(),
  label: z.string(),
  labelIsCustom: z.boolean().nullable(),
  providerName: z.string().nullable(),
  createdAt: expirySchema,
  lastUsedAt: expirySchema.nullable(),
  backupEligible: z.boolean(),
  backupState: z.boolean(),
});

export const credentialListDto = z.object({ credentials: z.array(credentialSchema) });
export const credentialIdsDto = z.object({ credentialIds: z.array(credentialIdSchema) });

export const passkeysContracts = {
  registrationOptions: defineRoute({
    validationErrors,
    method: 'post',
    path: '/passkeys/registration/options',
    operationId: 'passkeys_registrationOptions',
    summary: 'Start passkey registration',
    tags: ['passkeys'],
    description: mutationDescription,
    security: csrfSecurity,
    request: passkeyRequest({ body: z.union([z.strictObject({ email: emailSchema }), emptyBody]) }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Three-minute passkey registration ceremony.',
        content: {
          'application/json': {
            schema: registrationOptionsDto,
          },
        },
      },
    },
  }),
  registerPasskey: defineRoute({
    validationErrors,
    method: 'post',
    path: '/passkeys/registration/verify',
    operationId: 'passkeys_registerPasskey',
    summary: 'Verify passkey registration',
    tags: ['passkeys'],
    description: mutationDescription,
    security: csrfSecurity,
    request: passkeyRequest({
      body: z.strictObject({
        challengeId: identifierSchema,
        response: registrationResponseSchema,
        label: labelSchema.optional(),
      }),
    }),
    responses: {
      ...commonErrors,
      201: {
        description: 'Unverified signup or enrolled passkey. Signup includes an email proof.',
        content: {
          'application/json': {
            schema: sessionSchema.extend({ flowId: identifierSchema.optional(), expiresAt: expirySchema.optional() }),
          },
        },
      },
    },
  }),
  authenticationOptions: defineRoute({
    validationErrors,
    method: 'post',
    path: '/passkeys/authentication/options',
    operationId: 'passkeys_authenticationOptions',
    summary: 'Start passkey authentication',
    tags: ['passkeys'],
    description: mutationDescription,
    security: csrfSecurity,
    request: passkeyRequest({ body: emptyBody }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Three-minute passkey assertion ceremony.',
        content: {
          'application/json': {
            schema: authenticationOptionsDto,
          },
        },
      },
    },
  }),
  authenticatePasskey: defineRoute({
    validationErrors,
    method: 'post',
    path: '/passkeys/authentication/verify',
    operationId: 'passkeys_authenticatePasskey',
    summary: 'Verify passkey authentication',
    tags: ['passkeys'],
    description: mutationDescription,
    security: csrfSecurity,
    request: passkeyRequest({
      body: z.strictObject({ challengeId: identifierSchema, response: authenticationResponseSchema }),
    }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Cryptographically verified passkey session. An unverified email still limits access.',
        content: { 'application/json': { schema: sessionSchema } },
      },
    },
  }),
  listPasskeys: defineRoute({
    validationErrors,
    method: 'get',
    path: '/passkeys',
    operationId: 'passkeys_listPasskeys',
    summary: 'List passkeys',
    tags: ['passkeys'],
    description: 'Requires a full verified session where documented; recent proof is required for management changes.',
    security: cookieSecurity,
    request: passkeyRequest({}),
    responses: {
      ...commonErrors,
      200: {
        description: 'Owned active credentials in a full verified session.',
        content: { 'application/json': { schema: credentialListDto } },
      },
    },
  }),
  vaultCredentialIds: defineRoute({
    method: 'get',
    path: '/passkeys/vault-credentials',
    operationId: 'passkeys_vaultCredentialIds',
    summary: 'List WebAuthn credential IDs for local vault setup',
    tags: ['passkeys'],
    security: cookieSecurity,
    request: passkeyRequest({}),
    responses: {
      ...commonErrors,
      200: {
        description: 'Active WebAuthn credential IDs belonging to the verified account.',
        content: { 'application/json': { schema: credentialIdsDto } },
      },
    },
  }),
  renamePasskey: defineRoute({
    validationErrors,
    method: 'patch',
    path: '/passkeys/:id',
    operationId: 'passkeys_renamePasskey',
    summary: 'Rename a passkey',
    tags: ['passkeys'],
    description: mutationDescription,
    security: csrfSecurity,
    request: passkeyRequest({ body: z.strictObject({ label: labelSchema }), params: identityParams }),
    responses: { ...commonErrors, 204: { description: 'Passkey renamed after recent authentication.' } },
  }),
  revokePasskey: defineRoute({
    validationErrors,
    method: 'delete',
    path: '/passkeys/:id',
    operationId: 'passkeys_revokePasskey',
    summary: 'Revoke a passkey',
    tags: ['passkeys'],
    description: mutationDescription,
    security: csrfSecurity,
    request: passkeyRequest({ params: identityParams }),
    responses: {
      ...commonErrors,
      204: { description: 'Passkey and affected sessions revoked; a primary method must remain.' },
    },
  }),
};

export type RegistrationOptionsInput = z.output<typeof passkeysContracts.registrationOptions.request>;
export type RegisterPasskeyInput = z.output<typeof passkeysContracts.registerPasskey.request>;
export type AuthenticatePasskeyInput = z.output<typeof passkeysContracts.authenticatePasskey.request>;
export type RenamePasskeyInput = z.output<typeof passkeysContracts.renamePasskey.request>;
export type RevokePasskeyInput = z.output<typeof passkeysContracts.revokePasskey.request>;

const combinedRegistrationBody = z.strictObject({
  challengeId: identifierSchema,
  resume: z.literal(true).optional(),
  response: registrationResponseSchema,
});
const authenticationBody = z.strictObject({
  challengeId: identifierSchema,
  response: authenticationResponseSchema,
});
const stepUpIntent = z.string().min(1).max(1024);

export const combinedPasskeyContracts = {
  registrationOptions: defineRoute({
    ...passkeysContracts.registrationOptions,
    path: '/passkeys/combined/registration/options',
    operationId: 'passkeys_combinedRegistrationOptions',
    request: passkeyRequest({ body: z.strictObject({ email: emailSchema, preview: z.literal(true).optional() }) }),
  }),
  register: defineRoute({
    ...passkeysContracts.registerPasskey,
    path: '/passkeys/combined/registration/verify',
    operationId: 'passkeys_registerCombined',
    request: passkeyRequest({ body: combinedRegistrationBody }),
  }),
  authenticationOptions: defineRoute({
    ...passkeysContracts.authenticationOptions,
    path: '/passkeys/combined/authentication/options',
    operationId: 'passkeys_combinedAuthenticationOptions',
    request: passkeyRequest({
      body: z.strictObject({ credentialId: credentialIdSchema.optional() }),
    }),
  }),
  authenticate: defineRoute({
    ...passkeysContracts.authenticatePasskey,
    path: '/passkeys/combined/authentication/verify',
    operationId: 'passkeys_authenticateCombined',
    request: passkeyRequest({ body: authenticationBody }),
  }),
  stepUpOptions: defineRoute({
    ...passkeysContracts.authenticationOptions,
    path: '/passkeys/combined/step-up/options',
    operationId: 'passkeys_stepUpOptions',
    request: passkeyRequest({ body: z.strictObject({ intent: stepUpIntent }) }),
  }),
  stepUpVerify: defineRoute({
    ...passkeysContracts.authenticatePasskey,
    path: '/passkeys/combined/step-up/verify',
    operationId: 'passkeys_stepUpVerify',
    request: passkeyRequest({ body: authenticationBody.extend({ intent: stepUpIntent }) }),
  }),
};

export type CombinedRegistrationOptionsInput = z.output<typeof combinedPasskeyContracts.registrationOptions.request>;
export type CombinedRegistrationInput = z.output<typeof combinedPasskeyContracts.register.request>;
export type CombinedAuthenticationOptionsInput = z.output<
  typeof combinedPasskeyContracts.authenticationOptions.request
>;
export type CombinedAuthenticationInput = z.output<typeof combinedPasskeyContracts.authenticate.request>;

export type StepUpOptionsInput = z.output<typeof combinedPasskeyContracts.stepUpOptions.request>;
export type StepUpVerifyInput = z.output<typeof combinedPasskeyContracts.stepUpVerify.request>;

export const firstPasskeyContracts = {
  start: defineRoute({
    ...passkeysContracts.registrationOptions,
    path: '/passkeys/change/start',
    operationId: 'passkeys_firstStart',
    summary: 'Start first-passkey proof',
    request: passkeyRequest({ body: emptyBody }),
    responses: {
      ...commonErrors,
      200: {
        description: 'Independent proof required.',
        content: { 'application/json': { schema: factorPendingSchema } },
      },
    },
  }),
  options: defineRoute({
    ...passkeysContracts.registrationOptions,
    path: '/passkeys/change/registration/options',
    operationId: 'passkeys_firstOptions',
    summary: 'Verify proof and start first-passkey registration',
    request: passkeyRequest({
      body: z.strictObject({
        flowId: identifierSchema,
        factor: factorSchema.refine(({ kind, code }) => kind === 'recovery_code' || /^[0-9]{6}$/.test(code)),
      }),
    }),
  }),
  verify: defineRoute({
    ...passkeysContracts.registerPasskey,
    path: '/passkeys/change/registration/verify',
    operationId: 'passkeys_firstVerify',
    summary: 'Register the first passkey',
    request: passkeyRequest({
      body: z.strictObject({ challengeId: identifierSchema, response: registrationResponseSchema }),
    }),
    responses: {
      ...commonErrors,
      201: {
        description: 'Passkey registered and session rotated.',
        content: { 'application/json': { schema: sessionSchema } },
      },
    },
  }),
};

export type FirstPasskeyOptionsInput = z.output<typeof firstPasskeyContracts.options.request>;
export type FirstPasskeyVerifyInput = z.output<typeof firstPasskeyContracts.verify.request>;

const operation = { operationId: identifierSchema };
const pinScope = z.strictObject({
  tenantId: identifierSchema,
  scopeId: identifierSchema,
  generation: z.number().int().positive(),
});

export const replacementInventoryDto = z.object({
  expiresAt: expirySchema,
  vaults: z.array(
    pinScope.extend({
      kind: z.enum(['personal', 'family']).nullable(),
      objectId: identifierSchema.nullable(),
      words: z.boolean(),
    }),
  ),
});
export const replacementAssertionDto = authenticationOptionsDto.extend({ expiresAt: expirySchema });
export const replacementStartDto = z.object({
  ...operation,
  expiresAt: expirySchema,
  assertion: replacementAssertionDto.optional(),
});

function replacementRoute<const S extends z.ZodRawShape>(path: string, summary: string, body: S, output?: z.ZodType) {
  return defineRoute({
    ...passkeysContracts.registrationOptions,
    path: `/passkeys/change/replace/${path}`,
    operationId: `passkeys_replace_${path.replaceAll('/', '_')}`,
    summary,
    request: passkeyRequest({ body: z.strictObject(body) }),
    responses: {
      ...commonErrors,
      ...(output
        ? { 200: { description: summary, content: { 'application/json': { schema: output } } } }
        : { 204: { description: summary } }),
    },
  });
}

export const replacementContracts = {
  start: replacementRoute(
    'start',
    'Start replacement proof',
    { proof: z.enum(['passkey', 'email', 'totp']) },
    replacementStartDto,
  ),
  checklist: replacementRoute('checklist', 'Read the replacement checklist', operation, replacementInventoryDto),
  proof: replacementRoute(
    'proof',
    'Verify replacement proof',
    {
      ...operation,
      proof: z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('passkey'),
          challengeId: identifierSchema,
          response: authenticationResponseSchema,
        }),
        z.strictObject({ kind: z.enum(['email', 'totp']), code: z.string().regex(/^[0-9]{6}$/) }),
      ]),
    },
    replacementInventoryDto,
  ),
  options: replacementRoute(
    'registration/options',
    'Begin replacement registration',
    {
      ...operation,
      pinScopes: z.array(pinScope).max(256),
    },
    registrationOptionsDto,
  ),
  verify: replacementRoute(
    'registration/verify',
    'Stage the candidate passkey',
    {
      ...operation,
      challengeId: identifierSchema,
      response: registrationResponseSchema,
    },
    replacementAssertionDto,
  ),
  commit: replacementRoute(
    'commit',
    'Replace the passkey and rotate the session',
    {
      ...operation,
      challengeId: identifierSchema,
      response: authenticationResponseSchema,
    },
    sessionSchema,
  ),
  cancel: replacementRoute('cancel', 'Cancel passkey replacement', operation),
};

export type ReplacementBody<K extends keyof typeof replacementContracts> = z.output<
  (typeof replacementContracts)[K]['request']
>;

export const vaultPasskeyContracts = {
  authenticationOptions: defineRoute({
    ...passkeysContracts.authenticationOptions,
    path: '/authentication/options',
    operationId: 'vaultPasskeys_authenticationOptions',
    responses: {
      ...commonErrors,
      200: {
        description: 'Vault credential assertion options.',
        content: { 'application/json': { schema: vaultAuthenticationOptionsDto } },
      },
    },
  }),
  verify: defineRoute({
    ...passkeysContracts.authenticatePasskey,
    path: '/authentication/verify',
    operationId: 'vaultPasskeys_verify',
    responses: { ...commonErrors, 204: { description: 'Vault credential verified.' } },
  }),
  list: defineRoute({ ...passkeysContracts.listPasskeys, path: '/', operationId: 'vaultPasskeys_list' }),
  rename: defineRoute({ ...passkeysContracts.renamePasskey, path: '/:id', operationId: 'vaultPasskeys_rename' }),
  revoke: defineRoute({ ...passkeysContracts.revokePasskey, path: '/:id', operationId: 'vaultPasskeys_revoke' }),
};
