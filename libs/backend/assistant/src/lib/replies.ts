import { assistantSchema, type Database } from '@visomi-stack/backend-db';
import { and, eq, sql } from 'drizzle-orm';

import { databaseTime, type Transaction } from './balance/budget';
import { isJobId, maxChangeRounds, terminalStates, type JobState } from './policy';

const { assistantJobs: jobs } = assistantSchema;
const ownedJob = (userId: string, jobId: string) => and(eq(jobs.userId, userId), eq(jobs.id, jobId));
const decisions = { confirm: 'confirmed', discard: 'discarded' } as const;
const pendingChangeStates: readonly JobState[] = ['queued', 'waiting_app'];

export type JobReply = { action: 'confirm' | 'discard' | 'request_change'; round: number; operationId: string };

function alreadyApplied(job: typeof jobs.$inferSelect, { action, round, operationId }: JobReply) {
  if (action === 'request_change') {
    return job.changeIds[round] === operationId;
  }

  return job.changeIds.length === round && job.state === decisions[action] && job.decisionId === operationId;
}

export async function readJobReview(db: Database, userId: string, jobId: string) {
  if (!isJobId(jobId)) {
    return undefined;
  }

  const [job] = await db
    .select({
      state: jobs.state,
      round: sql<number>`cardinality(${jobs.changeIds})`,
      expiresAt: jobs.expiresAt,
      expired: sql<boolean>`${jobs.expiresAt} <= clock_timestamp()`,
      failureCode: jobs.failureCode,
      changeCode: jobs.changeCode,
    })
    .from(jobs)
    .where(ownedJob(userId, jobId));

  if (!job) {
    return undefined;
  }

  const state = job.expired && !terminalStates.includes(job.state) ? 'expired' : job.state;

  return {
    state,
    round: job.round,
    expiresAt: job.expiresAt,
    code: state === 'expired' ? null : (job.changeCode ?? job.failureCode),
  };
}

export async function replyToJob(db: Database | Transaction, userId: string, jobId: string, reply: JobReply) {
  if (!isJobId(jobId)) {
    return 'not_found';
  }

  const { action, round, operationId } = reply;

  return db.transaction(async (tx) => {
    const where = ownedJob(userId, jobId);
    const [job] = await tx.select().from(jobs).where(where).for('update');

    if (!job) {
      return 'not_found';
    }

    const currentRound = job.changeIds.length;
    const change = action === 'request_change';

    if (alreadyApplied(job, reply)) {
      return 'replayed';
    }

    const at = await databaseTime(tx);
    const changeUnavailable = change && (round >= maxChangeRounds || !job.resultId);
    const decidingWhilePending = !change && currentRound > 0 && pendingChangeStates.includes(job.state);

    if (
      !isJobId(operationId) ||
      job.changeIds.includes(operationId) ||
      currentRound !== round ||
      (job.state !== 'ready' && !decidingWhilePending) ||
      job.expiresAt.getTime() <= at ||
      changeUnavailable
    ) {
      return 'conflict';
    }

    const updatedAt = new Date(at);

    await tx
      .update(jobs)
      .set(
        change
          ? {
              state: 'queued',
              changeIds: [...job.changeIds, operationId],
              changeCode: null,
              attempt: 0,
              nextRunAt: updatedAt,
              updatedAt,
            }
          : { state: decisions[action], decisionId: operationId, updatedAt },
      )
      .where(where);

    return 'applied';
  });
}
