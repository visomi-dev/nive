import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, type MailLocale } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, desc, eq, gt, isNotNull, isNull, ne } from 'drizzle-orm';

import type { ChangeAuthorization } from '../change-proof/reference';
import { ChangeProof } from '../change-proof/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Flows, unavailable, type Flow } from '../shared/flows';
import { invalidate, lockEmail, lockIdentity, principal, requireFull, updatedPrincipal } from '../shared/identity';

import { normalizeEmail } from './normalization';

const { users, flows, credentials } = authSchema;

export class EmailIdentity {
  private readonly database = inject<Database>(DATABASE);
  private readonly changeProof = inject(ChangeProof);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  readonly flows = inject(Flows);

  async emailStart(
    sid: string,
    current: Express.User,
    locale: MailLocale,
    input?: string,
    change?: ChangeAuthorization,
  ) {
    if (change) {
      requireFull(current);
    }

    if (current.level !== 'unverified' && !change) {
      throw new HttpError(409, 'email_already_verified');
    }

    const email = normalizeEmail(input ?? current.email);

    await this.flows.limit('email-delivery', email, 5);

    const issued = await this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);

      let proof: Flow | undefined;

      if (change) {
        const authorized = await this.changeProof.consumeFor(
          tx,
          sid,
          current,
          { action: 'change-email', target: email },
          change,
        );

        proof = authorized;
      }

      if (!change && user.email && user.email !== email) {
        throw new HttpError(409, 'email_change_required');
      }

      if (!change) {
        await tx.update(users).set({ email }).where(eq(users.id, user.id));
      }

      const purpose = change ? 'email_change' : 'email_verify';
      const [previous] = await tx
        .select()
        .from(flows)
        .where(
          and(
            eq(flows.userId, user.id),
            eq(flows.purpose, purpose),
            isNull(flows.consumedAt),
            gt(flows.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(flows.createdAt))
        .limit(1)
        .for('update');

      if (previous) {
        if (previous.lastSentAt && Date.now() - previous.lastSentAt.getTime() < 60_000) {
          throw new HttpError(429, 'resend_cooldown');
        }

        if (previous.attempts >= 5) {
          throw unavailable();
        }
      }

      await tx
        .update(flows)
        .set({ consumedAt: new Date() })
        .where(and(eq(flows.userId, user.id), eq(flows.purpose, purpose), isNull(flows.consumedAt)));

      return this.flows.issue(
        tx,
        sid,
        purpose,
        {
          userId: user.id,
          authVersion: user.authVersion,
          email,
          ...(previous ? { attempts: previous.attempts, expiresAt: previous.expiresAt } : {}),
          ...(proof
            ? {
                data: { changeProofId: proof.id },
                expiresAt: new Date(Math.min(proof.expiresAt.getTime(), previous?.expiresAt.getTime() ?? Infinity)),
              }
            : {}),
        },
        true,
      );
    });

    await this.flows.deliver(issued.flow, issued.code, locale);

    const { flow } = issued;

    return { flowId: flow.id, expiresAt: flow.expiresAt };
  }

  async resumeCombinedVerification(sid: string, current: Express.User) {
    if (current.level !== 'unverified' || current.method !== 'passkey' || !current.methodId) {
      return undefined;
    }

    const methodId = current.methodId;

    return this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);

      if (!user.email || user.emailVerifiedAt) {
        return undefined;
      }

      const [combined] = await tx
        .select({ id: credentials.id })
        .from(credentials)
        .where(
          and(
            eq(credentials.id, methodId),
            eq(credentials.userId, user.id),
            eq(credentials.rpId, this.config.vaultRpId),
            isNull(credentials.revokedAt),
          ),
        );

      if (!combined) {
        return undefined;
      }

      const [flow] = await tx
        .select()
        .from(flows)
        .where(
          and(
            eq(flows.userId, user.id),
            eq(flows.authVersion, user.authVersion),
            eq(flows.email, user.email),
            eq(flows.purpose, 'email_verify'),
            isNull(flows.consumedAt),
            gt(flows.expiresAt, new Date()),
          ),
        )
        .orderBy(desc(flows.createdAt))
        .limit(1)
        .for('update');

      if (!flow) {
        return undefined;
      }

      if (flow.attempts >= 5) {
        throw unavailable();
      }

      if (flow.sessionId !== sid) {
        await tx.update(flows).set({ sessionId: sid }).where(eq(flows.id, flow.id));
      }

      return { flowId: flow.id, expiresAt: flow.expiresAt };
    });
  }

  async emailComplete(sid: string, current: Express.User, id: string, code: string, change = false) {
    if (change) {
      requireFull(current);
    }

    const reserved = await this.flows.reserveContinuation(sid, id, change ? 'email_change' : 'email_verify');

    return this.database.transaction(async (tx) => {
      await lockEmail(tx, reserved.email!);

      const user = await lockIdentity(tx, sid, current);
      const flow = await this.flows.locked(tx, sid, id, reserved.purpose);

      if (flow.userId !== user.id || flow.authVersion !== user.authVersion || (!change && user.email !== flow.email)) {
        throw unavailable();
      }

      if (change) {
        await this.changeProof.continuation(
          tx,
          sid,
          current,
          { action: 'change-email', target: flow.email! },
          flow.data.changeProofId!,
        );
      }

      this.flows.code(flow, code);
      const [claimed] = await tx
        .select()
        .from(users)
        .where(and(eq(users.email, flow.email!), isNotNull(users.emailVerifiedAt), ne(users.id, user.id)));

      if (claimed) {
        throw new HttpError(409, 'email_in_use');
      }

      await tx.update(users).set({ email: flow.email, emailVerifiedAt: new Date() }).where(eq(users.id, user.id));

      await this.flows.consume(tx, flow);

      const updated = await invalidate(tx, user.id, sid);

      const keepAuthTime = change || current.method === 'passkey';

      return {
        user: keepAuthTime ? updatedPrincipal(updated, current) : principal(updated, current.method!, current.methodId),
        previousEmail: change ? user.email : null,
      };
    });
  }
}
