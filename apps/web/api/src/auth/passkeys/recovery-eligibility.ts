import { authSchema } from '@visomi-stack/backend-db';
import { and, eq, isNull } from 'drizzle-orm';

import { unavailable } from '../shared/flows';
import type { Transaction, User } from '../shared/identity';

const { credentials, federatedIdentities } = authSchema;

export async function combinedPasskey(tx: Transaction, userId: string, rpId: string) {
  const rows = await tx
    .select()
    .from(credentials)
    .where(and(eq(credentials.userId, userId), isNull(credentials.revokedAt)))
    .limit(2);
  const [row] = rows;

  return rows.length === 1 && row.purpose === 'combined' && !row.pendingGrantId && row.rpId === rpId ? row : undefined;
}

export async function linkedGoogle(tx: Transaction, userId: string) {
  const [linked] = await tx
    .select({ id: federatedIdentities.id })
    .from(federatedIdentities)
    .where(and(eq(federatedIdentities.userId, userId), isNull(federatedIdentities.revokedAt)))
    .limit(1);

  return Boolean(linked);
}

// Pending enrollments and vault-only credentials cannot sign in.
export async function blocksLegacyRecovery(tx: Transaction, user: User, googleEnabled: boolean) {
  const google = googleEnabled ? linkedGoogle(tx, user.id) : false;
  const linked = await google;

  if (user.passwordHash || linked) {
    return false;
  }

  const keys = await tx
    .select({ purpose: credentials.purpose })
    .from(credentials)
    .where(and(eq(credentials.userId, user.id), isNull(credentials.revokedAt), isNull(credentials.pendingGrantId)));

  return keys.some(({ purpose }) => purpose === 'combined') && keys.every(({ purpose }) => purpose !== 'sign-in');
}

export async function requireEmailRecoveryEligibility(tx: Transaction, user: User) {
  const google = await linkedGoogle(tx, user.id);

  if (!user.emailVerifiedAt || user.passwordHash || google) {
    throw unavailable();
  }
}
