import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

import { sessions, users } from './schema-auth';

export const pushSubscriptions = pgTable(
  'notification_push_subscriptions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionId: varchar('session_id', { length: 128 })
      .notNull()
      .unique()
      .references(() => sessions.sid, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    locale: text('locale', { enum: ['en', 'es'] }).notNull(),
    vaultDeviceId: uuid('vault_device_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('notification_push_subscriptions_user_idx').on(t.userId),
    check(
      'notification_push_endpoint_format',
      sql`octet_length(${t.endpoint}) <= 2048 AND ${t.endpoint} ~ '^https://[a-z0-9.-]+/[^[:space:]#]*$'`,
    ),
    check('notification_push_p256dh_format', sql`${t.p256dh} ~ '^B[A-P][A-Za-z0-9_-]{84}[AEIMQUYcgkosw048]$'`),
    check('notification_push_auth_format', sql`${t.auth} ~ '^[A-Za-z0-9_-]{21}[AQgw]$'`),
    check('notification_push_locale', sql`${t.locale} IN ('en', 'es')`),
  ],
);
