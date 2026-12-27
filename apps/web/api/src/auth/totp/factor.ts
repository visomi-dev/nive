import { authSchema, type Database } from '@visomi-stack/backend-db';
import { and, eq } from 'drizzle-orm';

import { unavailable } from '../shared/flows';
import type { Transaction } from '../shared/identity';

import { decryptSecret, totpStep } from './secrets';

const { totpEnrollments } = authSchema;

export function establishedReplacementFactor(
  factor: Pick<typeof totpEnrollments.$inferSelect, 'activatedAt' | 'id' | 'sessionId'> | undefined,
  sid: string,
  sessionFactor?: string,
) {
  return Boolean(
    factor?.activatedAt &&
    Date.now() - factor.activatedAt.getTime() >= 24 * 60 * 60_000 &&
    factor.sessionId !== sid &&
    factor.id !== sessionFactor,
  );
}

export async function activeTotp(tx: Transaction | Database, userId: string) {
  const [factor] = await tx
    .select()
    .from(totpEnrollments)
    .where(and(eq(totpEnrollments.userId, userId), eq(totpEnrollments.status, 'active')));

  return factor;
}

export async function verifyTotp(
  tx: Transaction,
  enrollment: typeof totpEnrollments.$inferSelect,
  key: string,
  code: string,
) {
  const step = await totpStep(decryptSecret(enrollment.encryptedSecret, key), code);

  if (step <= enrollment.lastStep) {
    throw unavailable();
  }

  await tx.update(totpEnrollments).set({ lastStep: step }).where(eq(totpEnrollments.id, enrollment.id));
}
