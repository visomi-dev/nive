import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
} from '@simplewebauthn/server';
import { authSchema, type Database } from '@visomi-stack/backend-db';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull, or } from 'drizzle-orm';
import { z } from 'zod';

import type { authenticationResponseSchema, registrationResponseSchema } from './contract';

const { credentials } = authSchema;

const topLevel = z.looseObject({ crossOrigin: z.literal(false).optional(), topOrigin: z.undefined().optional() });

export function requireTopLevel(encoded: string): void {
  try {
    const clientData: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));

    if (topLevel.safeParse(clientData).success) {
      return;
    }
  } catch {
    // Match the verifier's controlled failure response.
  }

  throw new HttpError(400, 'passkey_invalid');
}

export function requireUserHandle(handle: string | undefined, userId: string, required = false): void {
  if ((required || handle) && handle !== Buffer.from(userId).toString('base64url')) {
    throw new HttpError(400, 'passkey_invalid');
  }
}

export function requireBackupEligibility(deviceType: string, backupEligible: boolean): void {
  if ((deviceType === 'multiDevice') !== backupEligible) {
    throw new HttpError(400, 'passkey_invalid');
  }
}

export async function vaultAssertionOptions(
  rpID: string,
  rows: Pick<typeof authSchema.credentials.$inferSelect, 'credentialId' | 'purpose'>[],
) {
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: 'required',
    allowCredentials: rows.map(({ credentialId }) => ({ id: credentialId })),
  });
  const combinedCredentialIds = rows
    .filter(({ purpose }) => purpose === 'combined')
    .map(({ credentialId }) => credentialId);

  return { options, ...(combinedCredentialIds.length && { combinedCredentialIds }) };
}

export async function hasCombinedRegistration(database: Database, credentialId: string, userId: string) {
  const [key] = await database
    .select({ id: credentials.id })
    .from(credentials)
    .where(
      and(
        eq(credentials.credentialId, credentialId),
        eq(credentials.userId, userId),
        eq(credentials.purpose, 'combined'),
      ),
    )
    .limit(1);

  return Boolean(key);
}

export async function registrationExclusions(
  database: Database,
  userId: string | undefined,
  purpose: typeof credentials.$inferSelect.purpose,
  rpId: string,
) {
  if (!userId) {
    return [];
  }

  const owned = await database
    .select()
    .from(credentials)
    .where(
      and(
        eq(credentials.userId, userId),
        isNull(credentials.revokedAt),
        or(eq(credentials.purpose, 'combined'), and(eq(credentials.purpose, purpose), eq(credentials.rpId, rpId))),
      ),
    );

  if (owned.some((credential) => credential.purpose === 'combined')) {
    throw new HttpError(409, 'active_passkey_exists');
  }

  return owned.map(({ credentialId, transports }) => ({
    id: credentialId,
    transports: transports as AuthenticatorTransport[],
  }));
}

export async function requireAssertionCandidate(
  database: Database,
  credentialId: string,
  purpose: 'sign-in' | 'combined',
  subjectId: string | null,
  enrollment?: Express.User,
) {
  const [candidate] = await database.select().from(credentials).where(eq(credentials.credentialId, credentialId));

  if (candidate?.purpose !== purpose) {
    throw new HttpError(400, 'passkey_invalid');
  }

  if (subjectId && subjectId !== candidate.userId) {
    throw new AuthHttpError(403, 'identity_mismatch');
  }

  const pendingGrant = candidate.pendingGrantId;
  const enrollmentMismatch =
    pendingGrant && (enrollment?.grantId !== pendingGrant || enrollment.methodId !== candidate.id);

  if (enrollmentMismatch) {
    throw new HttpError(400, 'passkey_invalid');
  }

  return candidate;
}

export async function combinedAuthenticationCredentials(
  database: Database,
  rpId: string,
  { credentialId, subjectId }: { credentialId?: string; subjectId?: string },
) {
  const allowed = await database
    .select({ credentialId: credentials.credentialId, userId: credentials.userId })
    .from(credentials)
    .where(
      and(
        eq(credentials.purpose, 'combined'),
        eq(credentials.rpId, rpId),
        isNull(credentials.revokedAt),
        isNull(credentials.pendingGrantId),
        credentialId ? eq(credentials.credentialId, credentialId) : undefined,
        subjectId ? eq(credentials.userId, subjectId) : undefined,
      ),
    );

  if (!allowed.length) {
    throw new HttpError(400, 'passkey_invalid');
  }

  return allowed;
}

export async function verifyPasskeyRegistration(
  response: z.output<typeof registrationResponseSchema>,
  expectedOrigin: string,
  expectedRPID: string,
  expectedChallenge: (value: string) => boolean,
) {
  const result = await verifyRegistrationResponse({
    response: { ...response, clientExtensionResults: {} },
    expectedChallenge,
    expectedOrigin,
    expectedRPID,
    requireUserPresence: true,
    requireUserVerification: true,
  }).catch(() => {
    throw new HttpError(400, 'passkey_invalid');
  });

  if (!result.verified || result.registrationInfo.credential.id !== response.id) {
    throw new HttpError(400, 'passkey_invalid');
  }

  return result.registrationInfo;
}

export async function verifyPasskeyAssertion(
  response: z.output<typeof authenticationResponseSchema>,
  credential: Pick<
    typeof credentials.$inferSelect,
    'credentialId' | 'publicKey' | 'counter' | 'transports' | 'backupEligible'
  >,
  expectedOrigin: string,
  expectedRPID: string,
  expectedChallenge: (value: string) => boolean,
) {
  const result = await verifyAuthenticationResponse({
    response: { ...response, clientExtensionResults: {} },
    credential: {
      id: credential.credentialId,
      publicKey: Buffer.from(credential.publicKey, 'base64url'),
      counter: credential.counter,
      transports: credential.transports,
    },
    expectedChallenge,
    expectedOrigin,
    expectedRPID,
    requireUserVerification: true,
  }).catch(() => {
    throw new HttpError(400, 'passkey_invalid');
  });

  if (!result.verified) {
    throw new HttpError(400, 'passkey_invalid');
  }

  return result.authenticationInfo;
}
