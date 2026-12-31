import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import { users } from './schema-auth';

export const jobStates = [
  'queued',
  'running',
  'waiting_app',
  'ready',
  'changes_requested',
  'confirmed',
  'discarded',
  'expired',
  'failed',
] as const;

export const jobFailureCodes = [
  'temporary_network',
  'temporary_provider',
  'handler_failed',
  'lease_expired',
  'time_limit',
  'call_limit',
  'cost_limit',
] as const;
export const changeOffTopicCode = 'assistant_change_off_topic';
export const changeRoundCodes = [...jobFailureCodes, changeOffTopicCode] as const;

export const jobLimits = { attempts: 4, activeMs: 600_000, modelCalls: 30, costMicroUsd: 100_000 } as const;
export const maxChangeRounds = 5;

const timestampColumn = (name: string) => timestamp(name, { withTimezone: true });
const allowed = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );

export const assistantJobs = pgTable(
  'assistant_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    state: text('state', { enum: jobStates }).notNull().default('queued'),
    failureCode: text('failure_code', { enum: jobFailureCodes }),
    attempt: integer('attempt').notNull().default(0),
    nextStep: integer('next_step').notNull().default(1),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestampColumn('lease_expires_at'),
    runStartedAt: timestampColumn('run_started_at'),
    nextRunAt: timestampColumn('next_run_at').notNull().defaultNow(),
    activeMs: integer('active_ms').notNull().default(0),
    modelCalls: integer('model_calls').notNull().default(0),
    costMicroUsd: integer('cost_micro_usd').notNull().default(0),
    batchId: uuid('batch_id'),
    batchPart: integer('batch_part'),
    batchPartCount: integer('batch_part_count'),
    createdAt: timestampColumn('created_at').notNull().defaultNow(),
    updatedAt: timestampColumn('updated_at').notNull().defaultNow(),
    expiresAt: timestampColumn('expires_at').notNull(),
    firstResultAt: timestampColumn('first_result_at'),
    resultId: uuid('result_id'),
    changeIds: uuid('change_ids')
      .array()
      .notNull()
      .default(sql`ARRAY[]::uuid[]`),
    decisionId: uuid('decision_id'),
    changeCode: text('change_code', { enum: changeRoundCodes }),
  },
  (t) => [
    unique('assistant_jobs_owner_id').on(t.userId, t.id),
    index('assistant_jobs_user_idx').on(t.userId, t.createdAt),
    index('assistant_jobs_due_idx')
      .on(t.nextRunAt)
      .where(sql`${t.state} = 'queued'`),
    index('assistant_jobs_expiry_idx')
      .on(t.expiresAt)
      .where(sql`${t.state} NOT IN ('confirmed', 'discarded', 'expired', 'failed')`),
    index('assistant_jobs_lease_expiry_idx')
      .on(t.leaseExpiresAt)
      .where(sql`${t.state} = 'running'`),
    uniqueIndex('assistant_jobs_one_running_per_user')
      .on(t.userId)
      .where(sql`${t.state} = 'running'`),
    uniqueIndex('assistant_jobs_batch_part_idx')
      .on(t.batchId, t.batchPart)
      .where(sql`${t.batchId} IS NOT NULL`),
    check('assistant_jobs_state', sql`${t.state} IN (${allowed(jobStates)})`),
    check(
      'assistant_jobs_review',
      sql`cardinality(${t.changeIds}) <= ${sql.raw(String(maxChangeRounds))}
        AND (cardinality(${t.changeIds}) = 0 OR ${t.resultId} IS NOT NULL)`,
    ),
    check(
      'assistant_jobs_change_code',
      sql`${t.changeCode} IS NULL OR (cardinality(${t.changeIds}) > 0
        AND ${t.state} IN ('ready', 'confirmed', 'discarded')
        AND ${t.changeCode} IN (${allowed(changeRoundCodes)}))`,
    ),
    check(
      'assistant_jobs_failure',
      sql`(${t.state} = 'failed') = (${t.failureCode} IS NOT NULL) AND ${t.failureCode} IN (${allowed(jobFailureCodes)})`,
    ),
    check(
      'assistant_jobs_ranges',
      sql`${t.attempt} BETWEEN 0 AND ${sql.raw(String(jobLimits.attempts))}
        AND ${t.nextStep} >= 1 AND ${t.activeMs} BETWEEN 0 AND ${sql.raw(String(jobLimits.activeMs))}
        AND ${t.modelCalls} BETWEEN 0 AND ${sql.raw(String(jobLimits.modelCalls))}
        AND ${t.costMicroUsd} BETWEEN 0 AND ${sql.raw(String(jobLimits.costMicroUsd))}
        AND ${t.expiresAt} > ${t.createdAt}`,
    ),
    check(
      'assistant_jobs_lease',
      sql`(${t.state} = 'running' AND ${t.attempt} > 0 AND ${t.leaseToken} IS NOT NULL
          AND ${t.runStartedAt} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL
          AND ${t.leaseExpiresAt} > ${t.runStartedAt})
        OR (${t.state} <> 'running' AND ${t.leaseToken} IS NULL
          AND ${t.runStartedAt} IS NULL AND ${t.leaseExpiresAt} IS NULL)`,
    ),
    check(
      'assistant_jobs_batch',
      sql`(${t.batchId} IS NULL AND ${t.batchPart} IS NULL AND ${t.batchPartCount} IS NULL)
        OR (${t.batchId} IS NOT NULL AND ${t.batchPart} IS NOT NULL AND ${t.batchPartCount} IS NOT NULL
          AND ${t.batchPartCount} >= 2 AND ${t.batchPart} BETWEEN 1 AND ${t.batchPartCount})`,
    ),
  ],
);

export const assistantJobSteps = pgTable(
  'assistant_job_steps',
  {
    jobId: uuid('job_id')
      .notNull()
      .references(() => assistantJobs.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
  },
  (t) => [primaryKey({ columns: [t.jobId, t.number] }), check('assistant_job_steps_number', sql`${t.number} >= 1`)],
);
