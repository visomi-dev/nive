import { randomUUID } from 'node:crypto';

import { assistantSchema, type Database } from '@visomi-stack/backend-db';
import { and, asc, eq, inArray, notInArray, or, sql, type SQLWrapper } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';

import {
  authorizeCall,
  databaseTime,
  releaseRun,
  reserveRun,
  settleCall,
  takeMonthlyCapNotices,
  type Transaction,
} from './balance/budget';
import type { AssistantBudget, ModelCallMaximum, ModelUsage } from './balance/prices';
import {
  changeOffTopicCode,
  finishedPartStates,
  isJobId,
  leaseMs,
  reviewWindowMs,
  retryDelay,
  terminalStates,
  type ChangeRoundCode,
  type JobFailureCode,
  type JobState,
} from './policy';

const { assistantJobs: jobs, assistantJobSteps: steps, jobLimits } = assistantSchema;

type Job = typeof jobs.$inferSelect;
type JobUpdate = Partial<typeof jobs.$inferInsert>;
type RunUpdate = JobUpdate & Pick<Job, 'state'>;

type RunResult =
  | 'ready'
  | 'waiting_app'
  | 'change_off_topic'
  | 'temporary_network'
  | 'temporary_provider'
  | 'handler_failed'
  | 'time_limit';

export type ChangeRound = { round: number; requestId: string; previousResultId: string };
export type Lease = { id: string; token: string; nextStep: number; remainingMs: number; change?: ChangeRound };
type BeforeRelease = () => Promise<void>;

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

function activeMs(job: Job, at: number) {
  if (!job.runStartedAt || !job.leaseExpiresAt) {
    return job.activeMs;
  }

  const stop = Math.min(at, job.leaseExpiresAt.getTime(), job.expiresAt.getTime());

  return Math.min(jobLimits.activeMs, job.activeMs + Math.max(0, stop - job.runStartedAt.getTime()));
}

function endRun(job: Job, at: number, state: JobState): RunUpdate {
  return {
    state,
    failureCode: null,
    changeCode: null,
    activeMs: activeMs(job, at),
    runStartedAt: null,
    leaseToken: null,
    leaseExpiresAt: null,
    updatedAt: new Date(at),
  };
}

function failRound(job: Job, at: number, code: ChangeRoundCode): RunUpdate {
  const patch = endRun(job, at, 'ready');

  if (code === 'time_limit') {
    patch.activeMs = jobLimits.activeMs;
  }

  if (job.changeIds.length > 0) {
    return { ...patch, changeCode: code };
  }

  return { ...patch, state: 'failed', failureCode: code === changeOffTopicCode ? 'handler_failed' : code };
}

function deadlineReached(job: Job, at: number): RunUpdate | undefined {
  if (job.expiresAt.getTime() <= at) {
    return endRun(job, at, 'expired');
  }

  if (activeMs(job, at) >= jobLimits.activeMs) {
    return failRound(job, at, 'time_limit');
  }

  return undefined;
}

function retry(job: Job, at: number, code: JobFailureCode): RunUpdate {
  const delay = retryDelay(job.attempt);

  return delay === undefined
    ? failRound(job, at, code)
    : { ...endRun(job, at, 'queued'), attempt: job.attempt + 1, nextRunAt: new Date(at + delay) };
}

async function save(tx: Transaction, job: Job, patch: JobUpdate) {
  if (job.state === 'running' && patch.state && patch.state !== 'running') {
    await releaseRun(tx, job, patch.activeMs ?? job.activeMs);
  }

  await tx
    .update(jobs)
    .set(patch)
    .where(and(eq(jobs.id, job.id), job.leaseToken ? eq(jobs.leaseToken, job.leaseToken) : undefined));
}

export class AssistantJobStore {
  constructor(
    private readonly db: Database,
    private readonly budget: AssistantBudget,
    private readonly reportMonthlyCap?: () => void,
  ) {}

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

  async resume(userId: string, jobId: string): Promise<boolean> {
    const [changed] = await this.db
      .update(jobs)
      .set({ state: 'queued', updatedAt: now, nextRunAt: now })
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.userId, userId),
          eq(jobs.state, 'waiting_app'),
          sql`${jobs.expiresAt} > ${now}`,
        ),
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
      const lease = await this.db.transaction(async (tx) => {
        const [job] = await tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.id, id), due))
          .for('update');

        if (!job) {
          return undefined;
        }

        const initialAt = await databaseTime(tx);
        const admission = await reserveRun(tx, job, token, this.budget, initialAt);

        if (admission.at === undefined) {
          if (admission.waitUntil) {
            await save(tx, job, { nextRunAt: admission.waitUntil, updatedAt: new Date(initialAt) });
          }

          return undefined;
        }

        const at = admission.at;
        const startedAt = new Date(at);

        await save(tx, job, {
          state: 'running',
          attempt: Math.max(job.attempt, 1),
          leaseToken: token,
          leaseExpiresAt: new Date(at + leaseMs),
          runStartedAt: startedAt,
          updatedAt: startedAt,
        });

        const requestId = job.changeIds.at(-1);

        return {
          id: job.id,
          token,
          nextStep: job.nextStep,
          remainingMs: Math.min(jobLimits.activeMs - job.activeMs, job.expiresAt.getTime() - at),
          change:
            requestId && job.resultId
              ? { round: job.changeIds.length, requestId, previousResultId: job.resultId }
              : undefined,
        };
      });

      return lease;
    } catch (error) {
      if (!leaseConflict.safeParse(error).success) {
        throw error;
      }

      return undefined;
    }
  }

  renew(lease: Lease, beforeRelease?: BeforeRelease) {
    return this.withLease(
      lease,
      async (tx, job, at) => {
        await save(tx, job, { leaseExpiresAt: new Date(at + leaseMs), updatedAt: new Date(at) });

        return true;
      },
      beforeRelease,
    );
  }

  recordStep(lease: Lease, number: number, beforeRelease?: BeforeRelease) {
    return this.withLease(
      lease,
      async (tx, job, at) => {
        if (!Number.isInteger(number) || number < 1 || number > job.nextStep) {
          throw new Error('assistant_step_invalid');
        }

        if (number === job.nextStep) {
          await tx.insert(steps).values({ jobId: job.id, number });

          await save(tx, job, { nextStep: number + 1, updatedAt: new Date(at) });
        }

        return true;
      },
      beforeRelease,
    );
  }

  authorizeModelCall(lease: Lease, callId: string, maximum: ModelCallMaximum, beforeRelease?: BeforeRelease) {
    if (!isJobId(callId)) {
      throw new Error('assistant_call_id_invalid');
    }

    return this.withLease(
      lease,
      async (tx, job, at) => {
        const result = await authorizeCall(tx, job, this.budget, callId, maximum);

        switch (result.status) {
          case 'authorized':
            await save(tx, job, {
              modelCalls: job.modelCalls + 1,
              costMicroUsd: job.costMicroUsd + result.amount,
              updatedAt: new Date(at),
            });

            return 'authorized' as const;
          case 'already_authorized':
            return result.status;
          case 'lease_lost':
            return false as const;
          default:
            await beforeRelease?.();

            await save(tx, job, failRound(job, at, result.status));

            return false as const;
        }
      },
      beforeRelease,
    );
  }

  settleModelCall(lease: Lease, callId: string, usage: ModelUsage, beforeRelease?: BeforeRelease) {
    if (!isJobId(callId)) {
      throw new Error('assistant_call_id_invalid');
    }

    return this.withLease(
      lease,
      async (tx, job, at) => {
        const savings = await settleCall(tx, job, this.budget, callId, usage);

        if (savings > 0) {
          await save(tx, job, { costMicroUsd: job.costMicroUsd - savings, updatedAt: new Date(at) });
        }

        return true;
      },
      beforeRelease,
    );
  }

  finish(lease: Lease, result: RunResult) {
    return this.withLease(lease, async (tx, job, at) => {
      let patch: RunUpdate;

      switch (result) {
        case 'ready': {
          const firstResultAt = job.firstResultAt ?? new Date(at);

          patch = {
            ...endRun(job, at, 'ready'),
            firstResultAt,
            expiresAt: new Date(Math.min(job.expiresAt.getTime(), firstResultAt.getTime() + reviewWindowMs)),
            resultId: lease.token,
          };
          break;
        }
        case 'change_off_topic':
          patch = failRound(job, at, changeOffTopicCode);
          break;
        case 'temporary_network':
        case 'temporary_provider':
          patch = retry(job, at, result);
          break;
        case 'handler_failed':
        case 'time_limit':
          patch = failRound(job, at, result);
          break;
        default:
          patch = endRun(job, at, result);
      }

      await save(tx, job, patch);

      return patch.state;
    });
  }

  async sweep() {
    const stale = and(
      notInArray(jobs.state, terminalStates),
      or(sql`${jobs.expiresAt} <= ${now}`, sql`${jobs.leaseExpiresAt} <= ${now}`),
    );
    const candidates = await this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(stale)
      .orderBy(sql`least(${jobs.expiresAt}, ${jobs.leaseExpiresAt})`)
      .limit(100);

    // One job and month per transaction keeps recovery and claims in the same lock order.
    for (const { id } of candidates) {
      await this.db.transaction(async (tx) => {
        const [job] = await tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.id, id), stale))
          .for('update', { skipLocked: true });

        if (!job) {
          return;
        }

        const at = await databaseTime(tx);

        await save(tx, job, deadlineReached(job, at) ?? retry(job, at, 'lease_expired'));
      });
    }

    if (this.reportMonthlyCap) {
      const notices = await takeMonthlyCapNotices(this.db);

      for (const _notice of notices) {
        this.reportMonthlyCap();
      }
    }

    return this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(due)
      .orderBy(asc(jobs.nextRunAt), asc(jobs.createdAt), asc(jobs.id))
      .limit(100);
  }

  private withLease<T>(
    lease: Lease,
    work: (tx: Transaction, job: Job, at: number) => Promise<T>,
    beforeRelease?: BeforeRelease,
  ) {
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

      const patch = deadlineReached(job, at);

      if (patch) {
        await beforeRelease?.();

        await save(tx, job, patch);

        return false as const;
      }

      return work(tx, job, at);
    });
  }
}
