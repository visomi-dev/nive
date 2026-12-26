import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, type MailLocale } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull } from 'drizzle-orm';

import { Flows, unavailable } from '../shared/flows';
import { lockIdentity, requireFull, type Transaction, type User } from '../shared/identity';
import { Factors, type Factor } from '../totp/service';

const { challenges, credentials, flows } = authSchema;
const purpose = 'first_passkey';

export async function requireNoActivePasskey(tx: Transaction, userId: string, credentialPurpose?: 'combined') {
  const [active] = await tx
    .select({ id: credentials.id })
    .from(credentials)
    .where(
      and(
        eq(credentials.userId, userId),
        isNull(credentials.revokedAt),
        credentialPurpose ? eq(credentials.purpose, credentialPurpose) : undefined,
      ),
    )
    .limit(1);

  if (active) {
    throw new HttpError(409, 'active_passkey_exists');
  }
}

export class FirstPasskeyProof {
  private readonly database = inject<Database>(DATABASE);
  private readonly flows = inject(Flows);
  private readonly factors = inject(Factors);

  async start(sid: string, current: Express.User, locale: MailLocale) {
    this.requireEligible(current);

    await this.flows.limit('first-passkey-start', current.id, 5);

    const issued = await this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);

      await requireNoActivePasskey(tx, user.id);

      const enrollment = await this.factors.active(tx, user.id);

      await tx
        .update(flows)
        .set({ consumedAt: new Date() })
        .where(and(eq(flows.sessionId, sid), eq(flows.purpose, purpose), isNull(flows.consumedAt)));

      await tx
        .delete(challenges)
        .where(and(eq(challenges.sessionId, sid), eq(challenges.purpose, 'combined-enrollment')));

      return this.flows.issue(
        tx,
        sid,
        purpose,
        {
          userId: user.id,
          authVersion: user.authVersion,
          email: user.email,
          data: { factorId: enrollment?.id },
        },
        !enrollment,
      );
    });
    const { flow, code } = issued;

    if (flow.codeHash) {
      await this.flows.deliver(flow, code, locale);
    }

    return { flowId: flow.id, expiresAt: flow.expiresAt.toISOString(), factor: flow.codeHash ? 'email' : 'totp' };
  }

  async reserve(sid: string, current: Express.User, flowId: string) {
    this.requireEligible(current);

    await this.flows.limit('first-passkey-proof', current.id, 10);

    await this.flows.reserve(sid, flowId, purpose);
  }

  async verify(tx: Transaction, sid: string, user: User, flowId: string, factor: Factor) {
    await requireNoActivePasskey(tx, user.id);

    const flow = await this.flows.locked(tx, sid, flowId, purpose);
    const enrollment = await this.factors.active(tx, user.id);

    if (
      flow.userId !== user.id ||
      flow.authVersion !== user.authVersion ||
      flow.email !== user.email ||
      flow.data.factorId !== enrollment?.id
    ) {
      throw unavailable();
    }

    if (enrollment) {
      await this.factors.verify(tx, user, factor);
    } else {
      if (factor.kind !== 'email') {
        throw unavailable();
      }

      this.flows.code(flow, factor.code);
    }

    await this.flows.consume(tx, flow);

    return this.binding(user, enrollment?.id);
  }

  async recheck(tx: Transaction, user: User, binding: string | null) {
    await requireNoActivePasskey(tx, user.id);

    const enrollment = await this.factors.active(tx, user.id);

    if (binding !== this.binding(user, enrollment?.id)) {
      throw unavailable();
    }
  }

  requireEligible(current: Express.User) {
    requireFull(current);

    if (!current.email || !current.emailVerified || (current.method !== 'password' && current.method !== 'google')) {
      throw new AuthHttpError(403, 'permission_denied');
    }
  }

  private binding(user: User, factorId: string | undefined) {
    return JSON.stringify([user.authVersion, user.email, user.emailVerifiedAt, factorId]);
  }
}
