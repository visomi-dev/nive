import { assistantQueueName } from '@nive/backend-assistant';
import { assistantBalanceSchema, assistantSchema, type DatabaseResource } from '@visomi-stack/backend-db';
import { and, asc, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { vi } from 'vitest';

import { requireIsolation } from './assistant-isolation-audit';

const { assistantJobs } = assistantSchema;
const { assistantBalanceLedger } = assistantBalanceSchema;
const queueKey = `bull:${assistantQueueName}`;
const pending = (state: string) => state === 'queued' || state === 'running';

export async function waitForRecovery(
  database: DatabaseResource,
  redis: Redis,
  { killedAt, ownerJobs, size }: { killedAt: number; ownerJobs: readonly string[]; size: string },
) {
  const [crashed] = ownerJobs;
  const lock = `${queueKey}:${crashed}:lock`;
  const initialLockMs = await redis.pttl(lock);
  let snapshot: unknown;
  let atOneMinute: unknown;

  try {
    const outcomes = await vi.waitFor(
      async () => {
        const rows = await database.db
          .select({
            id: assistantJobs.id,
            state: assistantJobs.state,
            attempt: assistantJobs.attempt,
            nextRunAt: assistantJobs.nextRunAt,
            failureCode: assistantJobs.failureCode,
          })
          .from(assistantJobs);
        const outstanding = rows.filter(({ state }) => pending(state));
        const ownerPending = outstanding.filter(({ id }) => ownerJobs.includes(id)).length;
        const head = rows.find(({ id }) => id === crashed);
        const [lockMs, markedStalled, stalledCheckMs] = await Promise.all([
          redis.pttl(lock),
          redis.sismember(`${queueKey}:stalled`, crashed),
          redis.pttl(`${queueKey}:stalled-check`),
        ]);

        snapshot = {
          elapsedMs: Date.now() - killedAt,
          ownerPending,
          otherPending: outstanding.length - ownerPending,
          headState: head?.state,
          headAttempt: head?.attempt,
          due: head && head.nextRunAt.getTime() <= Date.now(),
          lockMs,
          markedStalled,
          stalledCheckMs,
        };

        if (Date.now() - killedAt >= 60_000) {
          atOneMinute ??= snapshot;
        }

        requireIsolation(outstanding.length === 0, `Jobs still pending ${JSON.stringify(snapshot)}`);

        return new Map(rows.map(({ id, ...outcome }) => [id, outcome]));
      },
      { timeout: size === 'large' ? 240_000 : 130_000, interval: 250 },
    );

    return outcomes;
  } finally {
    const [events, claims] = await Promise.all([
      redis.xrange(`${queueKey}:events`, String(killedAt), '+'),
      database.db
        .select({ at: assistantBalanceLedger.at })
        .from(assistantBalanceLedger)
        .where(and(eq(assistantBalanceLedger.jobId, crashed), eq(assistantBalanceLedger.kind, 1)))
        .orderBy(asc(assistantBalanceLedger.at)),
    ]);
    const milestones = [];

    for (const [streamId, fields] of events) {
      const [eventField, event, jobField, id] = fields;

      if (eventField === 'event' && jobField === 'jobId' && id === crashed && event !== 'duplicated') {
        milestones.push({ event, elapsedMs: Number(streamId.split('-')[0]) - killedAt });
      }
    }

    const resumedMs = claims[1] && claims[1].at.getTime() - killedAt;

    process.stdout.write(
      `Assistant crash recovery ${JSON.stringify({ initialLockMs, resumedMs, milestones, atOneMinute, snapshot })}\n`,
    );
  }
}
