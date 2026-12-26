import { createHash, randomUUID } from 'node:crypto';

import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt } from 'drizzle-orm';

import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { lockSession, type Transaction } from '../shared/identity';

const { challenges } = authSchema;

type Challenge = typeof challenges.$inferSelect;
export type ChallengePurpose = Challenge['purpose'];
type ChallengeContext = { subjectId?: string; email?: string; binding?: string; expiresAt?: Date };

export const passkeyHash = (value: string) => createHash('sha256').update(value).digest('hex');

export function authenticationPurpose(purpose: 'sign-in' | 'combined'): ChallengePurpose {
  return purpose === 'combined' ? 'combined-authentication' : 'authentication';
}

export function isCombinedCeremony(purpose: ChallengePurpose): boolean {
  return [
    'combined-signup',
    'combined-authentication',
    'combined-step-up',
    'combined-enrollment',
    'combined-replacement',
  ].includes(purpose);
}

function boundChallenge(config: AuthConfig, sid: string, id: string, purpose: ChallengePurpose, binding?: string) {
  return and(
    eq(challenges.id, id),
    eq(challenges.sessionId, sid),
    eq(challenges.purpose, purpose),
    gt(challenges.expiresAt, new Date()),
    binding ? eq(challenges.binding, binding) : undefined,
    ...(isCombinedCeremony(purpose)
      ? [eq(challenges.rpId, config.vaultRpId), eq(challenges.origin, config.origin)]
      : []),
  );
}

function requireChallenge(pending: Challenge | undefined): Challenge {
  if (!pending) {
    throw new HttpError(400, 'challenge_invalid');
  }

  return pending;
}

export class PasskeyChallenges {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  async issue(sid: string, purpose: ChallengePurpose, value: string, context: ChallengeContext = {}) {
    return this.database.transaction(async (tx) => {
      await lockSession(tx, sid);

      return this.write(tx, sid, purpose, value, context);
    });
  }

  // The caller holds the session lock while replacing its pending challenge.
  async write(
    tx: Transaction,
    sid: string,
    purpose: ChallengePurpose,
    value: string,
    { expiresAt = new Date(Date.now() + this.config.challengeMaxAge), ...context }: ChallengeContext,
  ) {
    const id = randomUUID();

    await tx.delete(challenges).where(eq(challenges.sessionId, sid));

    await tx.insert(challenges).values({
      id,
      sessionId: sid,
      purpose,
      ...context,
      challengeHash: passkeyHash(value),
      ...(isCombinedCeremony(purpose) && { rpId: this.config.vaultRpId, origin: this.config.origin }),
      expiresAt,
    });

    return id;
  }

  async consume(sid: string, id: string, purpose: ChallengePurpose, binding?: string) {
    // Consumption commits before cryptographic verification: even a failed attempt cannot reuse it.
    return this.database.transaction(async (tx) => {
      await lockSession(tx, sid);

      return this.remove(tx, sid, id, purpose, binding);
    });
  }

  async read(sid: string, id: string, purpose: ChallengePurpose) {
    // Finish registration and consume its challenge together, so a transient database failure can be retried.
    const [pending] = await this.database
      .select()
      .from(challenges)
      .where(boundChallenge(this.config, sid, id, purpose));

    return requireChallenge(pending);
  }

  async remove(tx: Transaction, sid: string, id: string, purpose: ChallengePurpose, binding?: string) {
    const [pending] = await tx
      .delete(challenges)
      .where(boundChallenge(this.config, sid, id, purpose, binding))
      .returning();

    return requireChallenge(pending);
  }
}
