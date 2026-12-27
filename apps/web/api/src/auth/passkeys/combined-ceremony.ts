import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { authSchema, type Database } from '@visomi-stack/backend-db';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull } from 'drizzle-orm';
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

export async function requireAssertionCandidate(database: Database, credentialId: string, subjectId: string | null) {
  const [candidate] = await database.select().from(credentials).where(eq(credentials.credentialId, credentialId));

  if (!candidate) {
    throw new HttpError(400, 'passkey_invalid');
  }

  if (subjectId && subjectId !== candidate.userId) {
    throw new AuthHttpError(403, 'identity_mismatch');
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
        eq(credentials.rpId, rpId),
        isNull(credentials.revokedAt),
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

export function credentialWriteFailed(error: unknown): never {
  // Drizzle wraps the PostgreSQL error in a query error.
  const cause = error instanceof Error ? error.cause : undefined;
  const conflict = z.object({
    code: z.literal('23505'),
    constraint: z.literal('auth_credentials_one_active_per_user_idx'),
  });

  if (conflict.safeParse(cause).success) {
    throw new HttpError(409, 'active_passkey_exists');
  }

  throw error;
}
