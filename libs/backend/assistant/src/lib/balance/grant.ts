import { createHmac } from 'node:crypto';

import { assistantBalanceSchema, authSchema, type Database } from '@visomi-stack/backend-db';
import { and, eq, isNotNull } from 'drizzle-orm';

const {
  assistantBalanceAccounts: accounts,
  assistantBalanceLedger: ledger,
  assistantGrantEmails,
  freeGrantMicroUsd,
} = assistantBalanceSchema;
const { users } = authSchema;

type EmailFingerprint = (normalizedEmail: string) => string;

function emailFingerprint(environment: NodeJS.ProcessEnv): EmailFingerprint {
  const key = environment['ASSISTANT_GRANT_HMAC_SECRET'];

  if (!key || Buffer.byteLength(key) < 32) {
    throw new Error('assistant_grant_secret_invalid');
  }

  return (normalizedEmail) => createHmac('sha256', key).update(normalizedEmail, 'utf8').digest('hex');
}

export async function grantAssistantBalance(
  db: Database,
  userId: string,
  fingerprint: EmailFingerprint = emailFingerprint(process.env),
) {
  const grant = db.transaction(async (tx) => {
    // Auth persists the result of normalizeEmail when verifying an address.
    const [user] = await tx
      .select({ email: users.email })
      .from(users)
      .where(and(eq(users.id, userId), isNotNull(users.emailVerifiedAt)))
      .for('update');

    if (!user?.email) {
      return false;
    }

    const [account] = await tx.select({ userId: accounts.userId }).from(accounts).where(eq(accounts.userId, userId));

    if (account) {
      return false;
    }

    const [claim] = await tx
      .insert(assistantGrantEmails)
      .values({ fingerprint: fingerprint(user.email) })
      .onConflictDoNothing()
      .returning({ fingerprint: assistantGrantEmails.fingerprint });

    if (!claim) {
      return false;
    }

    await tx.insert(accounts).values({ userId, availableMicroUsd: freeGrantMicroUsd });

    await tx.insert(ledger).values({ userId, operationId: userId, kind: 0, amountMicroUsd: freeGrantMicroUsd });

    return true;
  });

  return grant.catch(() => {
    throw new Error('assistant_grant_failed');
  });
}
