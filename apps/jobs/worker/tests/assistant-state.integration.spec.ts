import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { AssistantJobStore, replyToJob, runAssistantJob, type JobHandler } from '@nive/backend-assistant';
import { assistantSchema, createDatabase } from '@visomi-stack/backend-db';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { assistantChildLaunch, runChildHandler } from '../src/assistant-process';

import { inventedBudget, maximum, syntheticGrant, verifiedAssistantUser } from './support/assistant-budget';
import { assertReaped } from './support/assistant-process-check';

const { assistantJobs: jobs, jobLimits } = assistantSchema;
const future = () => new Date(Date.now() + 3_600_000);
const ready: JobHandler = async () => ({ state: 'ready' });

let fixture: Awaited<ReturnType<typeof testPostgres>> | undefined;
let database: ReturnType<typeof createDatabase>;
let store: AssistantJobStore;

beforeAll(async () => {
  const isolated = await testPostgres();

  fixture = isolated;
  database = createDatabase(isolated.url);
  store = new AssistantJobStore(database.db, inventedBudget);
});

beforeEach(async () => {
  await database.pool.query('DELETE FROM auth_users');
});

afterAll(async () => {
  try {
    await database?.close();
  } finally {
    await fixture?.stop();
  }
});

async function user() {
  const id = await verifiedAssistantUser(database);

  await syntheticGrant(database.db, id);

  return id;
}

async function readJob(id: string) {
  const [job] = await database.db.select().from(jobs).where(eq(jobs.id, id));

  return job;
}

async function makeDue(id: string) {
  await database.pool.query(
    "UPDATE assistant_jobs SET next_run_at = clock_timestamp() - interval '1 second' WHERE id = $1",
    [id],
  );
}

it('runs a requested change in a fresh built child and preserves the result while content is unavailable', async () => {
  const owner = await user();
  const id = await store.create(owner, future());
  const entry = new URL('../../../../dist/apps/jobs/worker/assistant-child.js', import.meta.url);
  const pids: number[] = [];
  const handler: JobHandler = async (job) => {
    const { executable, args, options } = assistantChildLaunch(entry);
    const child = spawn(executable, args, options);

    pids.push(child.pid!);

    return runChildHandler(job, child);
  };
  const run = () => runAssistantJob(store, handler, id, { waitForHandlerOnAbort: true });

  await expect(run()).resolves.toBe('ready');

  const original = await readJob(id);

  expect(original.resultId).toBeTruthy();

  const reply = { action: 'request_change', round: 0, operationId: randomUUID() } as const;

  await expect(replyToJob(database.db, owner, id, reply)).resolves.toBe('applied');

  await expect(run()).resolves.toBe('waiting_app');

  const waiting = await readJob(id);

  expect(waiting).toMatchObject({
    state: 'waiting_app',
    modelCalls: original.modelCalls,
    nextStep: original.nextStep,
    resultId: original.resultId,
    changeIds: [reply.operationId],
    leaseToken: null,
  });

  await expect(replyToJob(database.db, owner, id, reply)).resolves.toBe('replayed');

  await expect(run()).resolves.toBe('ignored');

  await expect(readJob(id)).resolves.toEqual(waiting);

  expect(new Set(pids).size).toBe(2);
  assertReaped(pids);
});

it('rejects a second running row for the same person at the database boundary', async () => {
  const owner = await user();
  const first = await store.create(owner, future());
  const second = await store.create(owner, future());

  await expect(store.claim(first)).resolves.toBeDefined();

  await expect(
    database.pool.query(
      `UPDATE assistant_jobs SET state = 'running', attempt = 1, run_started_at = clock_timestamp(),
      lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() + interval '30 seconds' WHERE id = $1`,
      [second],
    ),
  ).rejects.toMatchObject({ code: '23505', constraint: 'assistant_jobs_one_running_per_user' });
});

it('aborts an uncooperative handler at the job’s remaining active-time limit', async () => {
  const owner = await user();
  const id = await store.create(owner, future());

  await database.db
    .update(jobs)
    .set({ activeMs: jobLimits.activeMs - 250 })
    .where(eq(jobs.id, id));

  let signal: AbortSignal | undefined;

  await runAssistantJob(
    store,
    (job) => {
      signal = job.signal;

      return new Promise(() => undefined);
    },
    id,
  );

  expect(signal?.aborted).toBe(true);

  await expect(readJob(id)).resolves.toMatchObject({
    state: 'failed',
    failureCode: 'time_limit',
    activeMs: jobLimits.activeMs,
  });
});

it.each([
  { modelCalls: 30, costMicroUsd: 30, code: 'call_limit' },
  { modelCalls: 1, costMicroUsd: 100_000, code: 'cost_limit' },
])('reserves usage atomically and permanently fails at $code', async ({ modelCalls, costMicroUsd, code }) => {
  const owner = await user();
  const id = await store.create(owner, future());

  let denied = 0;

  await runAssistantJob(
    store,
    async ({ authorizeModelCall }) => {
      for (let call = 0; call <= modelCalls; call++) {
        const result = await authorizeModelCall(randomUUID(), maximum(costMicroUsd / modelCalls));

        if (result === false) {
          denied += 1;
        }
      }

      return { state: 'ready' };
    },
    id,
  );

  await expect.poll(() => denied).toBe(1);

  await expect(readJob(id)).resolves.toMatchObject({ state: 'failed', failureCode: code, modelCalls, costMicroUsd });
});

it('only retries explicit temporary failures and persists backoff', async () => {
  const owner = await user();
  const permanent = await store.create(owner, future());

  await runAssistantJob(
    store,
    async () => {
      throw new Error('synthetic private value');
    },
    permanent,
  );

  await expect(readJob(permanent)).resolves.toMatchObject({
    state: 'failed',
    failureCode: 'handler_failed',
    attempt: 1,
  });

  const temporary = await store.create(owner, future());

  for (let attempt = 1; attempt <= jobLimits.attempts; attempt++) {
    await makeDue(temporary);

    await runAssistantJob(store, async () => ({ state: 'temporary_failure', code: 'temporary_network' }), temporary);

    const job = await readJob(temporary);

    expect(job.attempt).toBe(Math.min(attempt + 1, jobLimits.attempts));

    if (attempt < jobLimits.attempts) {
      expect(job.state).toBe('queued');
      const baseDelay = [10_000, 40_000, 160_000][attempt - 1];
      const delay = job.nextRunAt.getTime() - job.updatedAt.getTime();

      expect(delay).toBeGreaterThanOrEqual(baseDelay);
      expect(delay).toBeLessThanOrEqual(baseDelay * 1.5);

      await expect(store.claim(temporary)).resolves.toBeUndefined();
    }
  }

  await expect(readJob(temporary)).resolves.toMatchObject({
    state: 'failed',
    failureCode: 'temporary_network',
    attempt: 4,
  });
});

it('scopes review, resume, and batch status to the person and leaves terminal states closed', async () => {
  const owner = await user();
  const stranger = await user();
  const { batchId, parts } = await store.createBatch(owner, 2, future());
  const [first, second] = parts.sort((a, b) => (a.part ?? 0) - (b.part ?? 0));

  await runAssistantJob(store, async () => ({ state: 'temporary_failure', code: 'temporary_provider' }), first.id);

  await makeDue(first.id);

  await runAssistantJob(
    store,
    async ({ authorizeModelCall, recordStep }) => {
      await authorizeModelCall(randomUUID(), maximum(50));

      await recordStep(1);

      return { state: 'waiting_app' };
    },
    first.id,
  );

  await expect(store.resume(stranger, first.id)).resolves.toBe(false);

  await expect(store.resume(owner, first.id)).resolves.toBe(true);

  await runAssistantJob(store, ready, first.id);

  await expect(readJob(first.id)).resolves.toMatchObject({ state: 'ready', modelCalls: 1, nextStep: 2, attempt: 2 });

  await expect(
    replyToJob(database.db, owner, first.id, { action: 'confirm', round: 0, operationId: randomUUID() }),
  ).resolves.toBe('applied');

  await expect(store.resume(owner, first.id)).resolves.toBe(false);

  await expect(store.batchFinished(owner, batchId)).resolves.toBe(false);

  await runAssistantJob(store, ready, second.id);

  await expect(
    replyToJob(database.db, owner, second.id, { action: 'discard', round: 0, operationId: randomUUID() }),
  ).resolves.toBe('applied');

  await expect(store.batchFinished(owner, batchId)).resolves.toBe(true);

  await expect(store.batchFinished(stranger, batchId)).resolves.toBe(false);

  await expect(store.batchFinished(owner, randomUUID())).resolves.toBe(false);
});
