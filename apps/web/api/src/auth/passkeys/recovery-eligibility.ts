import { authSchema } from '@visomi-stack/backend-db';
import { and, eq, isNull } from 'drizzle-orm';

import { unavailable } from '../shared/flows';
import type { Transaction, User } from '../shared/identity';

const { credentials, federatedIdentities } = authSchema;

export async function combinedPasskey(tx: Transaction, userId: string, rpId: string) {
  const [row] = await tx
    .select()
    .from(credentials)
    .where(and(eq(credentials.userId, userId), isNull(credentials.revokedAt)))
    .limit(1);

  return row?.rpId === rpId ? row : undefined;
}

export async function linkedGoogle(tx: Transaction, userId: string) {
  const [linked] = await tx
    .select({ id: federatedIdentities.id })
    .from(federatedIdentities)
    .where(and(eq(federatedIdentities.userId, userId), isNull(federatedIdentities.revokedAt)))
    .limit(1);

  return Boolean(linked);
}

export async function blocksLegacyRecovery(tx: Transaction, user: User, googleEnabled: boolean) {
  const google = googleEnabled ? linkedGoogle(tx, user.id) : false;
  const linked = await google;

  if (user.passwordHash || linked) {
    return false;
  }

  const [key] = await tx
    .select({ id: credentials.id })
    .from(credentials)
    .where(and(eq(credentials.userId, user.id), isNull(credentials.revokedAt)))
    .limit(1);

  return Boolean(key);
}

export async function requireEmailRecoveryEligibility(tx: Transaction, user: User) {
  const google = await linkedGoogle(tx, user.id);

  if (!user.emailVerifiedAt || user.passwordHash || google) {
    throw unavailable();
  }
}
