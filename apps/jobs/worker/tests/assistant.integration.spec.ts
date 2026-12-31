import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import {
  AssistantJobStore,
  assistantQueueName,
  createAssistantConsumer,
  createAssistantQueue,
  runAssistantJob,
  type JobHandler,
} from '@nive/backend-assistant';
import { assistantSchema, createDatabase } from '@visomi-stack/backend-db';
import { runTestCompose, testPostgres } from '@visomi-stack/dev-testing/postgres';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

import {
  inventedBudget,
  inventedBudgetEnvironment,
  syntheticGrant,
  usage,
  verifiedAssistantUser,
} from './support/assistant-budget';

const { assistantJobs: jobs, assistantJobSteps: steps, jobLimits } = assistantSchema;
const queueKey = (suffix: string) => `bull:${assistantQueueName}:${suffix}`;
const future = () => new Date(Date.now() + 3_600_000);
const reportFailure = () => undefined;
const ready: JobHandler = async () => ({ state: 'ready' });
const workerEntry = fileURLToPath(new URL('../../../../dist/apps/jobs/worker/main.js', import.meta.url));
const workers: { close: () => Promise<void>; running: Promise<void>; connection: Redis }[] = [];
const children = new Set<ChildProcess>();
const releases: (() => void)[] = [];

let fixture: Awaited<ReturnType<typeof testPostgres>> | undefined;
let database: ReturnType<typeof createDatabase>;
let redisUrl: string;
let redis: Redis;
let producer: ReturnType<typeof createAssistantQueue>;
let store: AssistantJobStore;

beforeAll(async () => {
  const isolated = await testPostgres();

  fixture = isolated;
  database = createDatabase(isolated.url);
  store = new AssistantJobStore(database.db, inventedBudget);

  await runTestCompose(fixture.compose, ['up', '-d', '--wait', 'redis']);

  const { stdout } = await runTestCompose(fixture.compose, ['port', 'redis', '6379']);
  const port = /^(?:127\.0\.0\.1:)?(\d+)$/.exec(stdout.trim())?.[1];

  if (!port) {
    throw new Error('test_redis_port_unavailable');
  }

  redisUrl = `redis://127.0.0.1:${port}`;
  redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0 });
  redis.on('error', reportFailure);

  await redis.connect();
});

beforeEach(async () => {
  await redis.flushdb();

  await database.pool.query('DELETE FROM auth_users');

  producer = createAssistantQueue(redis, reportFailure);
});

afterEach(async () => {
  releases.splice(0).forEach((release) => release());

  for (const worker of workers.splice(0)) {
    try {
      await worker.close();

      await worker.running;
    } finally {
      worker.connection.disconnect();
    }
  }

  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');

      child.kill('SIGKILL');

      await exit;
    }
  }

  children.clear();

  await producer?.close();
});

afterAll(async () => {
  try {
    await producer?.close();
  } finally {
    redis?.disconnect();

    try {
      await database?.close();
    } finally {
      await fixture?.stop();
    }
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

async function expireLease(id: string) {
  await database.pool.query(
    `UPDATE assistant_jobs SET run_started_at = statement_timestamp() - interval '31 seconds',
      lease_expires_at = statement_timestamp() - interval '1 second' WHERE id = $1`,
    [id],
  );
}

async function enqueueDue() {
  const due = await store.sweep();

  await producer.enqueue(due.map(({ id }) => id));
}

async function startConsumer(handler: JobHandler, concurrency = 2) {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: true });

  connection.on('error', reportFailure);
  const worker = createAssistantConsumer(
    connection,
    concurrency,
    async (id) => {
      await runAssistantJob(store, handler, id);
    },
    reportFailure,
  );

  const running = worker.waitUntilReady().then(() => worker.run());

  workers.push({ close: () => worker.close(), running, connection });

  await worker.waitUntilReady();

  await expect.poll(() => worker.isRunning()).toBe(true);
}

it('recovers after a process dies midway, preserves reservations and checkpoints, and fences the old claim', async () => {
  const owner = await user();
  const id = await store.create(owner, future());
  const entry = fileURLToPath(new URL('./support/crash-worker.ts', import.meta.url));
  const child = spawn(process.execPath, ['--import', 'tsx', entry, id], {
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: fixture?.url,
      TSX_TSCONFIG_PATH: fileURLToPath(new URL('../../../../tsconfig.base.json', import.meta.url)),
    },
    stdio: 'ignore',
  });

  children.add(child);

  await expect.poll(() => jobCheckpoint(id), { timeout: 10_000 }).toBe(2);

  const previous = await readJob(id);
  const oldLease = { id, token: previous.leaseToken ?? '', nextStep: 2, remainingMs: 600_000 };
  const exit = once(child, 'exit');

  child.kill('SIGKILL');

  await expect(exit).resolves.toEqual([null, 'SIGKILL']);

  await expireLease(id);

  await expect(store.recordStep(oldLease, 2)).resolves.toBe(false);

  await store.sweep();

  await expect(readJob(id)).resolves.toMatchObject({
    state: 'queued',
    attempt: 2,
    activeMs: 30_000,
    modelCalls: 1,
    costMicroUsd: 100,
  });

  await makeDue(id);

  const recorded: number[] = [];
  let staleWrite: boolean | undefined;

  await startConsumer(async ({ nextStep, recordStep }) => {
    recorded.push(nextStep);
    const accepted = await store.recordStep(oldLease, nextStep);

    staleWrite = accepted;

    await recordStep(nextStep);

    return { state: 'ready' };
  });

  await enqueueDue();

  await expect.poll(() => readJob(id)).toMatchObject({ state: 'ready', attempt: 2, nextStep: 3 });

  await expect(store.authorizeModelCall(oldLease, randomUUID(), usage(1))).resolves.toBe(false);

  await expect(store.finish(oldLease, 'ready')).resolves.toBe(false);

  expect(staleWrite).toBe(false);
  expect(recorded).toEqual([2]);
  const persisted = await database.db
    .select({ number: steps.number })
    .from(steps)
    .where(eq(steps.jobId, id))
    .orderBy(steps.number);

  expect(persisted).toEqual([{ number: 1 }, { number: 2 }]);
});

async function jobCheckpoint(id: string) {
  const job = await readJob(id);

  return job.nextStep;
}

it('exhausts the same retry budget after repeated crashes', async () => {
  const owner = await user();
  const id = await store.create(owner, future());

  for (let attempt = 1; attempt <= jobLimits.attempts; attempt++) {
    await makeDue(id);

    await expect(store.claim(id)).resolves.toBeDefined();

    await expireLease(id);

    await store.sweep();
  }

  await expect(readJob(id)).resolves.toMatchObject({ state: 'failed', failureCode: 'lease_expired', attempt: 4 });
});

it('recreates a lost Redis wake-up and ignores duplicate and unknown deliveries', async () => {
  const owner = await user();
  const id = await store.create(owner, future());
  let handled = 0;

  await enqueueDue();

  await expect(redis.exists(queueKey(id))).resolves.toBe(1);

  await redis.flushdb();

  await expect(redis.exists(queueKey(id))).resolves.toBe(0);

  await startConsumer(async () => {
    handled++;

    return { state: 'ready' };
  });

  await enqueueDue();

  await expect.poll(() => readJob(id)).toMatchObject({ state: 'ready', attempt: 1 });

  await expect.poll(() => redis.exists(queueKey(id))).toBe(0);

  const unknown = randomUUID();

  await producer.enqueue([id, id, unknown]);

  await expect.poll(() => redis.exists(queueKey(id), queueKey(unknown))).toBe(0);

  expect(handled).toBe(1);
});

it('runs two people concurrently while the first person’s jobs run in order', async () => {
  const owner = await user();
  const other = await user();
  const first = await store.create(owner, future());
  const second = await store.create(owner, future());
  const concurrent = await store.create(other, future());
  const started = new Set<string>();
  const gate = new Promise<void>((resolve) => releases.push(resolve));

  await startConsumer(async ({ id }) => {
    started.add(id);

    if (id === first) {
      await gate;
    }

    return { state: 'ready' };
  });

  // Send the later wake-up first to exercise the database's order check.
  await producer.enqueue([second, first, concurrent]);

  await expect.poll(() => readJob(concurrent)).toMatchObject({ state: 'ready' });

  await expect.poll(() => readJob(first)).toMatchObject({ state: 'running' });

  await expect(store.claim(second)).resolves.toBeUndefined();

  expect(started).toEqual(new Set([first, concurrent]));

  await expect(readJob(second)).resolves.toMatchObject({ state: 'queued', attempt: 0 });

  releases.pop()?.();

  await expect.poll(() => readJob(first)).toMatchObject({ state: 'ready' });

  await enqueueDue();

  await expect.poll(() => readJob(second)).toMatchObject({ state: 'ready', attempt: 1 });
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
        const result = await authorizeModelCall(randomUUID(), usage(costMicroUsd / modelCalls));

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
      await authorizeModelCall(randomUUID(), usage(50));

      await recordStep(1);

      return { state: 'waiting_app' };
    },
    first.id,
  );

  await expect(store.transition(stranger, first.id, 'queued')).resolves.toBe(false);

  await expect(store.transition(owner, first.id, 'queued')).resolves.toBe(true);

  await runAssistantJob(store, ready, first.id);

  await expect(store.transition(owner, first.id, 'changes_requested')).resolves.toBe(true);

  await expect(store.transition(owner, first.id, 'queued')).resolves.toBe(true);

  await runAssistantJob(store, ready, first.id);

  await expect(readJob(first.id)).resolves.toMatchObject({ state: 'ready', modelCalls: 1, nextStep: 2, attempt: 2 });

  await expect(store.transition(owner, first.id, 'confirmed')).resolves.toBe(true);

  await expect(store.transition(owner, first.id, 'queued')).resolves.toBe(false);

  await expect(store.batchFinished(owner, batchId)).resolves.toBe(false);

  await runAssistantJob(store, ready, second.id);

  await expect(store.transition(owner, second.id, 'discarded')).resolves.toBe(true);

  await expect(store.batchFinished(owner, batchId)).resolves.toBe(true);

  await expect(store.batchFinished(stranger, batchId)).resolves.toBe(false);

  await expect(store.batchFinished(owner, randomUUID())).resolves.toBe(false);
});

it('expires old work while preserving a terminal decision', async () => {
  const owner = await user();
  const id = await store.create(owner, future());
  const confirmed = await store.create(owner, future());

  await database.pool.query(
    `UPDATE assistant_jobs SET created_at = clock_timestamp() - interval '2 hours',
      expires_at = clock_timestamp() - interval '1 hour', state = 'confirmed' WHERE id = $1`,
    [confirmed],
  );

  await database.pool.query(
    `UPDATE assistant_jobs SET created_at = clock_timestamp() - interval '2 hours',
      expires_at = clock_timestamp() - interval '1 hour' WHERE id = $1`,
    [id],
  );

  await enqueueDue();

  await expect(readJob(id)).resolves.toMatchObject({ state: 'expired', attempt: 0 });

  await expect(readJob(confirmed)).resolves.toMatchObject({ state: 'confirmed' });
});

function spawnWorker() {
  const worker = spawn(process.execPath, [workerEntry], {
    env: {
      NODE_ENV: 'test',
      ASSISTANT_JOBS: 'on',
      DATABASE_URL: fixture?.url,
      QUEUE_REDIS_URL: redisUrl,
      ...inventedBudgetEnvironment,
    },
    stdio: 'ignore',
  });

  children.add(worker);

  return worker;
}

it('refuses to start when Redis can evict queue keys', async () => {
  await redis.config('SET', 'maxmemory-policy', 'allkeys-lru');

  try {
    const worker = spawnWorker();

    await expect(once(worker, 'exit')).resolves.toEqual([1, null]);
  } finally {
    await redis.config('SET', 'maxmemory-policy', 'noeviction');
  }
});

it('sweeps PostgreSQL at startup and periodically through the compiled worker', async () => {
  const owner = await user();
  const first = await store.create(owner, future());
  const worker = spawnWorker();

  await expect.poll(() => readJob(first), { timeout: 10_000 }).toMatchObject({ state: 'ready', nextStep: 4 });

  const second = await store.create(owner, future());

  await expect.poll(() => readJob(second), { timeout: 10_000 }).toMatchObject({ state: 'ready', nextStep: 4 });

  const exit = once(worker, 'exit');

  worker.kill('SIGTERM');

  await expect(exit).resolves.toEqual([0, null]);
});

it('stores only random job IDs and BullMQ bookkeeping in every Redis key and value', async () => {
  const owner = await user();
  const id = await store.create(owner, future());

  await enqueueDue();

  await expect.poll(() => redis.hget(queueKey('meta'), 'version')).toBe('bullmq:6.7.12');

  const keys = await redis.keys('*');

  expect(new Set(keys)).toEqual(new Set(['events', 'id', 'marker', 'meta', 'wait', id].map(queueKey)));
  const sequence = await redis.get(queueKey('id'));
  const waiting = await redis.lrange(queueKey('wait'), 0, -1);
  const marker = await redis.zrange(queueKey('marker'), 0, '-1', 'WITHSCORES');
  const metadata = await redis.hgetall(queueKey('meta'));
  const job = await redis.hgetall(queueKey(id));
  const events = await redis.xrange(queueKey('events'), '-', '+');

  expect(sequence).toBe('1');
  expect(waiting).toEqual([id]);
  expect(marker).toEqual(['0', '0']);
  expect(metadata).toEqual({ 'opts.maxLenEvents': '10000', version: 'bullmq:6.7.12' });
  expect(job).toEqual({
    name: 'wake',
    data: '{}',
    opts: expect.any(String),
    timestamp: expect.stringMatching(/^\d+$/u),
    delay: '0',
    priority: '0',
  });
  expect(JSON.parse(job['opts'])).toEqual({
    jobId: id,
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: true,
    stackTraceLimit: 0,
  });
  expect(events).toEqual([
    [expect.stringMatching(/^\d+-\d+$/u), ['event', 'added', 'jobId', id, 'name', 'wake']],
    [expect.stringMatching(/^\d+-\d+$/u), ['event', 'waiting', 'jobId', id]],
  ]);
  expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
  expect(id).not.toBe(owner);
});
