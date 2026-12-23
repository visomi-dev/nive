import {
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server';
import { authSchema, type Database } from '@visomi-stack/backend-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';

import type { AuthConfig } from '../shared/config';

import { combinedVaultAssertionSchema } from './contract';

const { challenges, credentials } = authSchema;

type Challenge = typeof challenges.$inferSelect;
type Purpose = Challenge['purpose'];

const topLevel = z.looseObject({ crossOrigin: z.literal(false).optional(), topOrigin: z.undefined().optional() });

export function authenticationPurpose(purpose: 'sign-in' | 'combined'): Purpose {
  return purpose === 'combined' ? 'combined-authentication' : 'authentication';
}

export function isCombinedCeremony(purpose: Purpose): boolean {
  return purpose === 'combined-signup' || purpose === 'combined-authentication';
}

export function boundChallenge(config: AuthConfig, sid: string, id: string, purpose: Purpose) {
  return and(
    eq(challenges.id, id),
    eq(challenges.sessionId, sid),
    eq(challenges.purpose, purpose),
    gt(challenges.expiresAt, new Date()),
    ...(isCombinedCeremony(purpose)
      ? [eq(challenges.rpId, config.vaultRpId), eq(challenges.origin, config.origin)]
      : []),
  );
}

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

export function requireCombinedVaultAssertion(response: unknown): void {
  const parsed = combinedVaultAssertionSchema.safeParse(response);

  if (!parsed.success) {
    throw new HttpError(400, 'passkey_invalid');
  }

  requireTopLevel(parsed.data.response.clientDataJSON);
}

export function requireChallenge(pending: Challenge | undefined): Challenge {
  if (!pending) {
    throw new HttpError(400, 'challenge_invalid');
  }

  return pending;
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

export async function hasCombinedRegistration(database: Database, credentialId: string) {
  const [key] = await database
    .select({ id: credentials.id })
    .from(credentials)
    .where(and(eq(credentials.credentialId, credentialId), eq(credentials.purpose, 'combined')))
    .limit(1);

  return Boolean(key);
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
        credentialId ? eq(credentials.credentialId, credentialId) : undefined,
        subjectId ? eq(credentials.userId, subjectId) : undefined,
      ),
    );

  if (!allowed.length) {
    throw new HttpError(400, 'passkey_invalid');
  }

  return allowed;
}

export async function verifyPasskeyAssertion(
  response: AuthenticationResponseJSON,
  credential: typeof credentials.$inferSelect,
  expectedOrigin: string,
  expectedRPID: string,
  expectedChallenge: (value: string) => boolean,
) {
  const result = await verifyAuthenticationResponse({
    response,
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
