import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { authSchema } from '@visomi-stack/backend-db';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt } from 'drizzle-orm';
import { z } from 'zod';

import type { AuthConfig } from '../shared/config';

import { combinedVaultAssertionSchema } from './contract';

const { challenges } = authSchema;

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
