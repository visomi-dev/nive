import { randomUUID } from 'node:crypto';

import { assistantSchema, type Database } from '@visomi-stack/backend-db';
import { and, asc, eq, inArray, notInArray, or, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import {
  finishedPartStates,
  isJobId,
  leaseMs,
  personTransitionSources,
  retryDelay,
  terminalStates,
  type JobFailureCode,
  type JobState,
  type PersonTransition,
} from './policy';

const { assistantJobs: jobs, assistantJobSteps: steps, jobLimits } = assistantSchema;

type Job = typeof jobs.$inferSelect;
type JobUpdate = Partial<typeof jobs.$inferInsert>;
type RunUpdate = JobUpdate & Pick<Job, 'state'>;
type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export type Lease = { id: string; token: string; nextStep: number; remainingMs: number };
type RunResult = 'ready' | 'waiting_app' | 'temporary_network' | 'temporary_provider' | 'handler_failed' | 'time_limit';

const now = sql`statement_timestamp()`;
const other = alias(jobs, 'other_job');
const position = (job: Record<'createdAt' | 'batchPart' | 'id', SQLWrapper>) =>
  sql`(${job.createdAt}, coalesce(${job.batchPart}, 0), ${job.id})`;
const due = sql`${jobs.state} = 'queued' AND ${jobs.nextRunAt} <= ${now} AND ${jobs.expiresAt} > ${now}
  AND NOT EXISTS (
    SELECT 1 FROM ${jobs} AS other_job WHERE ${other.userId} = ${jobs.userId}
    AND (${other.state} = 'running' OR (
      ${other.state} = 'queued' AND ${other.expiresAt} > ${now} AND ${position(other)} < ${position(jobs)}
    ))
  )`;
const leaseConflict = z.object({
  cause: z.object({ code: z.literal('23505'), constraint: z.literal('assistant_jobs_one_running_per_user') }),
});

async function databaseTime(tx: Transaction) {
  const { rows } = await tx.execute<{ ms: number }>(
    sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision AS ms`,
  );

  return rows[0].ms;
}

function activeMs(job: Job, at: number) {
  if (!job.runStartedAt || !job.leaseExpiresAt) {
    return job.activeMs;
  }

  const stop = Math.min(at, job.leaseExpiresAt.getTime(), job.expiresAt.getTime());

  return Math.min(jobLimits.activeMs, job.activeMs + Math.max(0, stop - job.runStartedAt.getTime()));
}

function endRun(job: Job, at: number, state: JobState, failureCode: JobFailureCode | null = null): RunUpdate {
  return {
    state,
    failureCode,
    activeMs: failureCode === 'time_limit' ? jobLimits.activeMs : activeMs(job, at),
    runStartedAt: null,
    leaseToken: null,
    leaseExpiresAt: null,
    updatedAt: new Date(at),
  };
}

function expired(job: Job, at: number): JobUpdate | undefined {
  if (activeMs(job, at) >= jobLimits.activeMs) {
    return endRun(job, at, 'failed', 'time_limit');
  }

  if (job.expiresAt.getTime() <= at) {
    return endRun(job, at, 'expired');
  }

  return undefined;
}

function retry(job: Job, at: number, code: JobFailureCode): RunUpdate {
  const delay = retryDelay(job.attempt);

  return delay === undefined
    ? endRun(job, at, 'failed', code)
    : { ...endRun(job, at, 'queued'), attempt: job.attempt + 1, nextRunAt: new Date(at + delay) };
}

async function save(tx: Transaction, job: Job, patch: JobUpdate) {
  await tx
    .update(jobs)
    .set(patch)
    .where(and(eq(jobs.id, job.id), job.leaseToken ? eq(jobs.leaseToken, job.leaseToken) : undefined));
}

export class AssistantJobStore {
  constructor(private readonly db: Database) {}

  async create(userId: string, expiresAt: Date) {
    const [job] = await this.db.insert(jobs).values({ userId, expiresAt }).returning({ id: jobs.id });

    return job.id;
  }

  async createBatch(userId: string, partCount: number, expiresAt: Date) {
    if (!Number.isInteger(partCount) || partCount < 2 || partCount > 1_000) {
      throw new Error('assistant_batch_size_invalid');
    }

    const batchId = randomUUID();
    const parts = await this.db
      .insert(jobs)
      .values(
        Array.from({ length: partCount }, (_, part) => ({
          userId,
          expiresAt,
          batchId,
          batchPart: part + 1,
          batchPartCount: partCount,
        })),
      )
      .returning({ id: jobs.id, part: jobs.batchPart });

    return { batchId, parts };
  }

  async batchFinished(userId: string, batchId: string): Promise<boolean> {
    const [result] = await this.db
      .select({
        finished: sql<boolean>`count(*) = max(${jobs.batchPartCount})
          AND bool_and(${inArray(jobs.state, finishedPartStates)})`,
      })
      .from(jobs)
      .where(and(eq(jobs.userId, userId), eq(jobs.batchId, batchId)));

    return result.finished === true;
  }

  async transition(userId: string, jobId: string, target: PersonTransition): Promise<boolean> {
    if (!Object.hasOwn(personTransitionSources, target)) {
      return false;
    }

    const sources = personTransitionSources[target];
    const [changed] = await this.db
      .update(jobs)
      .set({ state: target, updatedAt: now, ...(target === 'queued' ? { nextRunAt: now } : {}) })
      .where(
        and(eq(jobs.id, jobId), eq(jobs.userId, userId), inArray(jobs.state, sources), sql`${jobs.expiresAt} > ${now}`),
      )
      .returning({ id: jobs.id });

    return Boolean(changed);
  }

  async claim(id: string): Promise<Lease | undefined> {
    if (!isJobId(id)) {
      return undefined;
    }

    const token = randomUUID();

    try {
      const [job] = await this.db
        .update(jobs)
        .set({
          state: 'running',
          attempt: sql`greatest(${jobs.attempt}, 1)`,
          leaseToken: token,
          leaseExpiresAt: sql`${now} + ${leaseMs}::integer * interval '1 millisecond'`,
          runStartedAt: now,
          updatedAt: now,
        })
        .where(and(eq(jobs.id, id), due))
        .returning({ nextStep: jobs.nextStep, activeMs: jobs.activeMs });

      return job && { id, token, nextStep: job.nextStep, remainingMs: jobLimits.activeMs - job.activeMs };
    } catch (error) {
      if (!leaseConflict.safeParse(error).success) {
        throw error;
      }

      return undefined;
    }
  }

  renew(lease: Lease) {
    return this.withLease(lease, async (tx, job, at) => {
      await save(tx, job, { leaseExpiresAt: new Date(at + leaseMs), updatedAt: new Date(at) });

      return true;
    });
  }

  recordStep(lease: Lease, number: number) {
    return this.withLease(lease, async (tx, job, at) => {
      if (!Number.isInteger(number) || number < 1 || number > job.nextStep) {
        throw new Error('assistant_step_invalid');
      }

      if (number === job.nextStep) {
        await tx.insert(steps).values({ jobId: job.id, number });

        await save(tx, job, { nextStep: number + 1, updatedAt: new Date(at) });
      }

      return true;
    });
  }

  async reserveUsage(lease: Lease, modelCalls: number, costMicroUsd: number) {
    if ([modelCalls, costMicroUsd].some((amount) => !Number.isSafeInteger(amount) || amount < 0)) {
      throw new Error('assistant_usage_invalid');
    }

    return this.withLease(lease, async (tx, job, at) => {
      const calls = job.modelCalls + modelCalls;
      const cost = job.costMicroUsd + costMicroUsd;
      const callLimit = calls > jobLimits.modelCalls ? 'call_limit' : null;
      const costLimit = cost > jobLimits.costMicroUsd ? 'cost_limit' : null;
      const limit = callLimit ?? costLimit;

      if (limit) {
        await save(tx, job, endRun(job, at, 'failed', limit));

        return false;
      }

      await save(tx, job, { modelCalls: calls, costMicroUsd: cost, updatedAt: new Date(at) });

      return true;
    });
  }

  finish(lease: Lease, result: RunResult) {
    return this.withLease(lease, async (tx, job, at) => {
      let patch: RunUpdate;

      switch (result) {
        case 'temporary_network':
        case 'temporary_provider':
          patch = retry(job, at, result);
          break;
        case 'handler_failed':
        case 'time_limit':
          patch = endRun(job, at, 'failed', result);
          break;
        default:
          patch = endRun(job, at, result);
      }

      await save(tx, job, patch);

      return patch.state;
    });
  }

  async sweep() {
    await this.db.transaction(async (tx) => {
      const candidates = await tx
        .select()
        .from(jobs)
        .where(
          and(
            notInArray(jobs.state, terminalStates),
            or(sql`${jobs.expiresAt} <= ${now}`, sql`${jobs.leaseExpiresAt} <= ${now}`),
          ),
        )
        .orderBy(sql`least(${jobs.expiresAt}, ${jobs.leaseExpiresAt})`)
        .limit(100)
        .for('update', { skipLocked: true });
      const at = await databaseTime(tx);

      for (const job of candidates) {
        await save(tx, job, expired(job, at) ?? retry(job, at, 'lease_expired'));
      }
    });

    return this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(due)
      .orderBy(asc(jobs.nextRunAt), asc(jobs.createdAt), asc(jobs.id))
      .limit(100);
  }

  private withLease<T>(lease: Lease, work: (tx: Transaction, job: Job, at: number) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      const [job] = await tx
        .select()
        .from(jobs)
        .where(and(eq(jobs.id, lease.id), eq(jobs.leaseToken, lease.token), eq(jobs.state, 'running')))
        .for('update');
      const at = await databaseTime(tx);

      if (!job?.leaseExpiresAt || job.leaseExpiresAt.getTime() <= at) {
        return false as const;
      }

      const patch = expired(job, at);

      if (patch) {
        await save(tx, job, patch);

        return false as const;
      }

      return work(tx, job, at);
    });
  }
}
