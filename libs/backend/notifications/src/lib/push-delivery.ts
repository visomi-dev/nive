import { authSchema, notificationSchema, type Database } from '@visomi-stack/backend-db';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';

import type { WebPushConfig } from './config';
import { pushEndpoint } from './endpoint';
import { sendPush, type PushNotice, type PushSender } from './sender';

const { pushSubscriptions: subscriptions } = notificationSchema;
const { sessions, users } = authSchema;
const storedPrincipal = sql`${sessions.sess}->'passport'->'user'`;
const liveSession = and(
  isNull(sessions.revokedAt),
  sql`${sessions.expire} > statement_timestamp()`,
  sql`${storedPrincipal}->>'id' = ${subscriptions.userId}::text`,
  sql`${storedPrincipal}->>'level' = 'full'`,
  sql`${storedPrincipal}->>'method' <> 'local-agent'`,
  sql`${storedPrincipal}->'version' = to_jsonb(${users.authVersion})`,
  sql`${users.emailVerifiedAt} IS NOT NULL`,
);

export type PushOutcome = { sent: number; expired: number; failed: number };

function recipients(db: Pick<Database, 'select'>, userId: string, target?: SQL) {
  return db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .innerJoin(sessions, eq(sessions.sid, subscriptions.sessionId))
    .innerJoin(users, eq(users.id, subscriptions.userId))
    .where(and(eq(subscriptions.userId, userId), target, liveSession));
}

export async function hasPushRecipient(db: Pick<Database, 'select'>, userId: string): Promise<boolean> {
  const [recipient] = await recipients(db, userId).limit(1);

  return Boolean(recipient);
}

export class PushDelivery {
  constructor(
    private readonly database: Database,
    private readonly send: PushSender = (config, subscription, notice, signal) =>
      sendPush(config, subscription, notice, undefined, signal),
  ) {}

  async deliver(
    config: WebPushConfig,
    notice: PushNotice,
    userId: string,
    target?: SQL,
    signal?: AbortSignal,
  ): Promise<PushOutcome> {
    const recipient = and(eq(subscriptions.userId, userId), target);
    const rows = await (signal
      ? this.database.transaction(async (tx) => {
          signal.throwIfAborted();

          await tx.execute(sql`SET LOCAL statement_timeout = '1500ms'`);

          signal.throwIfAborted();

          return recipients(tx, userId, target);
        })
      : recipients(this.database, userId, target));
    const result: PushOutcome = { sent: 0, expired: 0, failed: 0 };

    for (const { id } of rows) {
      signal?.throwIfAborted();

      try {
        const outcome = await this.database.transaction(async (tx) => {
          if (signal) {
            signal.throwIfAborted();

            await tx.execute(sql`SET LOCAL statement_timeout = '1500ms'`);

            signal.throwIfAborted();
          }

          // Recheck each recipient and hold its row through the bounded POST. A takeover cannot
          // commit while a send to the previous owner is starting or still in flight.
          const [row] = await tx
            .select({ endpoint: subscriptions.endpoint, p256dh: subscriptions.p256dh, auth: subscriptions.auth })
            .from(subscriptions)
            .innerJoin(sessions, eq(sessions.sid, subscriptions.sessionId))
            .innerJoin(users, eq(users.id, subscriptions.userId))
            .where(and(eq(subscriptions.id, id), recipient, liveSession))
            .for('update', { of: subscriptions });

          if (!row) {
            return;
          }

          const { endpoint, p256dh, auth } = row;

          if (!pushEndpoint(endpoint)) {
            return 'failed';
          }

          signal?.throwIfAborted();
          const subscription = { endpoint, keys: { p256dh, auth } };
          const status = await (signal
            ? this.send(config, subscription, notice, signal)
            : this.send(config, subscription, notice));

          if (status === 404 || status === 410) {
            await tx
              .delete(subscriptions)
              .where(
                and(
                  eq(subscriptions.id, id),
                  eq(subscriptions.endpoint, endpoint),
                  eq(subscriptions.p256dh, p256dh),
                  eq(subscriptions.auth, auth),
                ),
              );

            return 'expired';
          }

          return status >= 200 && status < 300 ? 'sent' : 'failed';
        });

        if (outcome) {
          result[outcome]++;
        }
      } catch {
        result.failed++;
      }
    }

    return result;
  }
}
