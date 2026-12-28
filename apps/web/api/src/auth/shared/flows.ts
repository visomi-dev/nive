import { randomUUID } from 'node:crypto';

import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { AuthMail, inject, type MailLocale } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNull, lt, ne, sql } from 'drizzle-orm';

import { changeProofRequired } from '../change-proof/reference';

import { AUTH_CONFIG, type AuthConfig } from './config';
import { lockSession, type Transaction } from './identity';
import { digest, matches, pin } from './secrets';

const { flows, rateLimits } = authSchema;

export type Flow = typeof flows.$inferSelect;
type FlowInput = Partial<Pick<Flow, 'userId' | 'authVersion' | 'email' | 'data' | 'attempts' | 'expiresAt'>>;
export const unavailable = () => new HttpError(400, 'verification_failed');

export class Flows {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly mail = inject(AuthMail);

  async limit(purpose: string, identity: string, maximum = 10) {
    const allowed = await this.takeLimit(purpose, identity, maximum);

    if (!allowed) {
      throw new HttpError(429, 'rate_limited');
    }
  }

  async takeLimit(purpose: string, identity: string, maximum: number, windowMs = 600_000) {
    const key = digest(this.config.secret, `limit:${purpose}`, identity);
    const result = await this.database
      .insert(rateLimits)
      .values({ key, attempts: 1, expiresAt: new Date(Date.now() + windowMs) })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          attempts: sql`CASE WHEN ${rateLimits.expiresAt} <= now() THEN 1 ELSE LEAST(${rateLimits.attempts}+1, 10001) END`,
          expiresAt: sql`CASE WHEN ${rateLimits.expiresAt} <= now() THEN now()+${windowMs} * interval '1 millisecond' ELSE ${rateLimits.expiresAt} END`,
        },
      })
      .returning();

    return result[0].attempts <= maximum;
  }

  async create(sid: string, purpose: Flow['purpose'], input: FlowInput = {}, mailLocale?: MailLocale) {
    const issued = await this.database.transaction((tx) =>
      this.issue(tx, sid, purpose, input, mailLocale !== undefined),
    );

    if (mailLocale) {
      await this.deliver(issued.flow, issued.code, mailLocale);
    }

    return issued.flow;
  }

  async issue(tx: Transaction, sid: string, purpose: Flow['purpose'], input: FlowInput, send: boolean) {
    const id = randomUUID();
    const code = pin();

    await lockSession(tx, sid);

    const [flow] = await tx
      .insert(flows)
      .values({
        id,
        sessionId: sid,
        purpose,
        expiresAt: new Date(Date.now() + this.config.flowMaxAge),
        ...input,
        codeHash: send ? digest(this.config.secret, id, code) : null,
        lastSentAt: send ? new Date() : null,
      })
      .returning();

    return { flow, code };
  }

  async deliver(flow: Flow, code: string, locale: MailLocale) {
    try {
      await this.mail.code(flow.email!, mailPurpose(flow.purpose), code, locale);
    } catch {
      await this.database.update(flows).set({ consumedAt: new Date() }).where(eq(flows.id, flow.id));

      throw new HttpError(503, 'mail_unavailable');
    }
  }

  async reserve(sid: string, id: string, purpose?: Flow['purpose'], tx: Transaction | Database = this.database) {
    const [flow] = await tx
      .update(flows)
      .set({ attempts: sql`${flows.attempts}+1` })
      .where(
        and(
          eq(flows.id, id),
          eq(flows.sessionId, sid),
          purpose ? eq(flows.purpose, purpose) : ne(flows.purpose, 'account_change'),
          isNull(flows.consumedAt),
          gt(flows.expiresAt, new Date()),
          lt(flows.attempts, 5),
        ),
      )
      .returning();

    if (!flow) {
      throw unavailable();
    }

    return flow;
  }

  async reserveContinuation(sid: string, id: string, purpose?: Flow['purpose']) {
    return this.database.transaction(async (tx) => {
      const flow = await this.reserve(sid, id, purpose, tx);

      requireChangeContinuation(flow);

      return flow;
    });
  }

  async locked(tx: Transaction, sid: string, id: string, purpose?: Flow['purpose'], missing = unavailable) {
    await lockSession(tx, sid);

    const [flow] = await tx
      .select()
      .from(flows)
      .where(
        and(
          eq(flows.id, id),
          eq(flows.sessionId, sid),
          purpose ? eq(flows.purpose, purpose) : ne(flows.purpose, 'account_change'),
          isNull(flows.consumedAt),
          gt(flows.expiresAt, new Date()),
        ),
      )
      .for('update');

    if (!flow) {
      throw missing();
    }

    return flow;
  }

  code(flow: Flow, code: string) {
    if (!flow.codeHash || !matches(digest(this.config.secret, flow.id, code), flow.codeHash)) {
      throw unavailable();
    }
  }

  async consume(tx: Transaction, flow: Flow, missing = unavailable) {
    const [consumed] = await tx
      .update(flows)
      .set({ consumedAt: new Date() })
      .where(and(eq(flows.id, flow.id), isNull(flows.consumedAt), gt(flows.expiresAt, new Date())))
      .returning();

    if (!consumed) {
      throw missing();
    }
  }

  async resend(sid: string, id: string, locale: MailLocale) {
    await this.limit('resend', sid);

    const code = pin();
    const { flow, purpose } = await this.database.transaction(async (tx) => {
      const current = await this.locked(tx, sid, id);

      requireChangeContinuation(current);

      if (current.data.googleAccountId) {
        const account = await this.locked(tx, sid, current.data.googleAccountId, 'google_login');

        if (!account.data.googleAccount) {
          throw unavailable();
        }
      }

      if (
        !current.email ||
        !current.codeHash ||
        (current.data.requiredFactor === 'totp' && ['password_login', 'reauth'].includes(current.purpose)) ||
        current.attempts >= 5 ||
        current.purpose === 'enrollment' ||
        current.purpose === 'first_passkey' ||
        current.purpose === 'replace_passkey' ||
        current.purpose === 'passkey_recovery' ||
        current.purpose === 'account_change'
      ) {
        throw unavailable();
      }

      if (current.lastSentAt && Date.now() - current.lastSentAt.getTime() < 60_000) {
        throw new HttpError(429, 'resend_cooldown');
      }

      const [updated] = await tx
        .update(flows)
        .set({ codeHash: digest(this.config.secret, id, code), lastSentAt: new Date() })
        .where(eq(flows.id, id))
        .returning();

      return { flow: updated, purpose: current.purpose };
    });

    const publicRecovery = purpose === 'recovery' || purpose === 'password_reset';

    if (publicRecovery && !flow.userId) {
      return { flowId: flow.id, expiresAt: flow.expiresAt };
    }

    try {
      await this.mail.code(flow.email!, purpose, code, locale);
    } catch {
      await this.database.update(flows).set({ consumedAt: new Date() }).where(eq(flows.id, flow.id));

      if (!publicRecovery) {
        throw new HttpError(503, 'mail_unavailable');
      }
    }

    return { flowId: flow.id, expiresAt: flow.expiresAt };
  }
}

function mailPurpose(purpose: Flow['purpose']) {
  switch (purpose) {
    case 'first_passkey':
    case 'replace_passkey':
    case 'account_change':
      return 'reauth';
    case 'passkey_recovery':
      return 'recovery';
    default:
      return purpose;
  }
}

function requireChangeContinuation(flow: Flow) {
  if ((flow.purpose === 'email_change' || flow.purpose === 'google_link') && !flow.data.changeProofId) {
    throw changeProofRequired();
  }
}
