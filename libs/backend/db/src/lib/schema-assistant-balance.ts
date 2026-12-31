import { sql } from 'drizzle-orm';
import { check, date, index, integer, pgTable, primaryKey, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';

import { assistantJobs, jobLimits } from './schema-assistant';
import { users } from './schema-auth';

export const freeGrantMicroUsd = 5_000_000;
export const monthlyModelCapMicroUsd = 50_000_000;

export const assistantBalanceAccounts = pgTable(
  'assistant_balance_accounts',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    availableMicroUsd: integer('available_micro_usd').notNull(),
  },
  (t) => [
    check(
      'assistant_balance_nonnegative',
      sql`${t.availableMicroUsd} BETWEEN 0 AND ${sql.raw(String(freeGrantMicroUsd))}`,
    ),
  ],
);

export const assistantGrantEmails = pgTable(
  'assistant_grant_emails',
  { fingerprint: varchar('fingerprint', { length: 64 }).primaryKey() },
  (t) => [check('assistant_grant_email_fingerprint', sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`)],
);

export const assistantBalanceMonths = pgTable(
  'assistant_balance_months',
  {
    month: date('month').primaryKey(),
    modelMicroUsd: integer('model_micro_usd').notNull().default(0),
    serverMs: integer('server_ms').notNull().default(0),
    notice: integer('notice').notNull().default(0),
  },
  (t) => [
    check(
      'assistant_balance_month_ranges',
      sql`${t.modelMicroUsd} BETWEEN 0 AND ${sql.raw(String(monthlyModelCapMicroUsd))}
        AND ${t.serverMs} >= 0 AND ${t.notice} BETWEEN 0 AND 2`,
    ),
  ],
);

export const assistantBalanceLedger = pgTable(
  'assistant_balance_ledger',
  {
    operationId: uuid('operation_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => assistantBalanceAccounts.userId, { onDelete: 'cascade' }),
    jobId: uuid('job_id').references(() => assistantJobs.id, { onDelete: 'cascade' }),
    leaseToken: uuid('lease_token'),
    kind: integer('kind').$type<0 | 1 | 2 | 3 | 4>().notNull(),
    amountMicroUsd: integer('amount_micro_usd').notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    inputTokens: integer('input_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.operationId, t.kind] }),
    index('assistant_balance_ledger_user_idx').on(t.userId, t.at),
    index('assistant_balance_ledger_job_idx').on(t.jobId),
    check(
      'assistant_balance_ledger_operation',
      sql`(${t.kind} = 0 AND ${t.jobId} IS NULL AND ${t.leaseToken} IS NULL
        AND ${t.amountMicroUsd} = ${sql.raw(String(freeGrantMicroUsd))})
      OR (${t.kind} BETWEEN 1 AND 4 AND ${t.jobId} IS NOT NULL AND ${t.leaseToken} IS NOT NULL
        AND ${t.amountMicroUsd} BETWEEN 0 AND ${sql.raw(String(jobLimits.costMicroUsd))})`,
    ),
    check(
      'assistant_balance_ledger_tokens',
      sql`least(${t.inputTokens}, ${t.cacheReadTokens}, ${t.cacheWriteTokens}, ${t.outputTokens}) >= 0`,
    ),
  ],
);
