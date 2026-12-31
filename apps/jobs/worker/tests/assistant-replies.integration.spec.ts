import { randomUUID } from 'node:crypto';

import { AssistantJobStore, readJobReview, replyToJob, runAssistantJob, type JobReply } from '@nive/backend-assistant';
import { createAssistantJobHandler, type AssistantProposal } from '@nive/backend-assistant/agent';
import { assistantBalanceSchema, assistantSchema, createDatabase } from '@visomi-stack/backend-db';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { inventedBudget, maximum, syntheticGrant, usage, verifiedAssistantUser } from './support/assistant-budget';

const { assistantJobs: jobs, jobLimits } = assistantSchema;
const {
  assistantBalanceAccounts: accounts,
  assistantBalanceLedger: ledger,
  freeGrantMicroUsd,
} = assistantBalanceSchema;
const proposal: AssistantProposal = {
  version: 1,
  entries: [],
  questions: ['Review the synthetic statement'],
  warnings: [],
  documents: [{ status: 'read' }],
};
const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
const change = (round: number): JobReply => ({ action: 'request_change', round, operationId: randomUUID() });
const ready = async () => ({ state: 'ready' as const });

let fixture: Awaited<ReturnType<typeof testPostgres>> | undefined;
let database: ReturnType<typeof createDatabase>;
let store: AssistantJobStore;

beforeAll(async () => {
  const isolated = await testPostgres();

  fixture = isolated;
  database = createDatabase(isolated.url);
  store = new AssistantJobStore(database.db, inventedBudget);
});

afterAll(async () => {
  try {
    await database?.close();
  } finally {
    await fixture?.stop();
  }
});

async function createJob() {
  const owner = await verifiedAssistantUser(database);

  await syntheticGrant(database.db, owner);

  const id = await store.create(owner, new Date(Date.now() + 2 * sevenDaysMs));

  async function read() {
    const [job] = await database.db.select().from(jobs).where(eq(jobs.id, id));

    return job;
  }

  return { id, owner, read, reply: (input: JobReply) => replyToJob(database.db, owner, id, input) };
}

async function jobForReview() {
  const job = await createJob();

  await expect(runAssistantJob(store, ready, job.id)).resolves.toBe('ready');

  return job;
}

it('accepts one racing action and replays the winning operation without applying it again', async () => {
  const { reply, read } = await jobForReview();
  const requests = [change(0), { action: 'confirm', round: 0, operationId: randomUUID() }] satisfies JobReply[];
  const outcomes = await Promise.all(requests.map(reply));
  const [applied] = requests.filter((_request, index) => outcomes[index] === 'applied');

  expect(outcomes.sort()).toEqual(['applied', 'conflict']);

  const after = await read();

  await expect(reply(applied)).resolves.toBe('replayed');

  await expect(read()).resolves.toEqual(after);
});

it('retains the original review deadline, rejects stale replies and allows at most five change rounds', async () => {
  const { id, reply, read } = await jobForReview();
  const original = await read();
  const requests = Array.from({ length: 5 }, (_, round) => change(round));

  expect(original.expiresAt.getTime() - original.firstResultAt!.getTime()).toBe(sevenDaysMs);

  for (const request of requests) {
    await expect(reply(request)).resolves.toBe('applied');

    await expect(runAssistantJob(store, ready, id)).resolves.toBe('ready');

    await expect(reply({ action: 'discard', operationId: randomUUID(), round: request.round })).resolves.toBe(
      'conflict',
    );
  }

  await expect(reply(change(5))).resolves.toBe('conflict');

  await expect(reply(requests[0])).resolves.toBe('replayed');

  await expect(read()).resolves.toMatchObject({
    attempt: 1,
    expiresAt: original.expiresAt,
    firstResultAt: original.firstResultAt,
    changeIds: requests.map(({ operationId }) => operationId),
  });
});

it.each(['confirm', 'discard', 'expire'] as const)('refuses all new replies after %s', async (action) => {
  const { id, owner, reply, read } = await jobForReview();

  if (action === 'expire') {
    await database.db
      .update(jobs)
      .set({
        createdAt: sql`clock_timestamp() - interval '9 days'`,
        firstResultAt: sql`clock_timestamp() - interval '8 days'`,
        expiresAt: sql`clock_timestamp() - interval '1 day'`,
      })
      .where(eq(jobs.id, id));

    await expect(readJobReview(database.db, owner, id)).resolves.toMatchObject({ state: 'expired' });
  } else {
    await expect(reply({ action, operationId: randomUUID(), round: 0 })).resolves.toBe('applied');
  }

  const after = await read();

  for (const nextAction of ['confirm', 'discard', 'request_change'] as const) {
    await expect(reply({ action: nextAction, operationId: randomUUID(), round: 0 })).resolves.toBe('conflict');
  }

  await expect(read()).resolves.toEqual(after);
});

it('reopens the same round and prior result after a crash while retaining charged usage', async () => {
  const { id, reply, read } = await jobForReview();
  const { resultId } = await read();
  const request = change(0);

  await expect(reply(request)).resolves.toBe('applied');

  const lease = await store.claim(id);
  const crashed = lease!;

  await expect(store.authorizeModelCall(crashed, randomUUID(), maximum(100))).resolves.toBe('authorized');

  const staged = new Map<string, AssistantProposal>([
    [crashed.token, { ...proposal, warnings: ['Interrupted result'] }],
  ]);

  await database.db.execute(sql`UPDATE assistant_jobs SET run_started_at = clock_timestamp() - interval '31 seconds',
    lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = ${id}`);

  await store.sweep();

  await expect(read()).resolves.toMatchObject({
    state: 'queued',
    attempt: 2,
    modelCalls: 1,
    costMicroUsd: 100,
    resultId,
  });

  await expect(store.finish(crashed, 'ready')).resolves.toBe(false);

  await database.db
    .update(jobs)
    .set({ nextRunAt: sql`clock_timestamp()` })
    .where(eq(jobs.id, id));

  const openChange = vi.fn(async () => ({ request: 'Remove the review question', previousProposal: proposal }));
  const corrected = { ...proposal, questions: [] };
  const handler = createAssistantJobHandler({
    openDocument: async () => ({ mediaType: 'text/csv', bytes: new Uint8Array() }),
    openChange,
    toolsFor: () => [],
    createModel: () => ({ call: async () => ({ stopReason: 'complete', result: corrected, usage: usage(1) }) }),
    sink: async (jobId, result, _signal, candidate) => {
      expect(jobId).toBe(id);
      staged.set(candidate, result);
    },
  });

  await expect(runAssistantJob(store, handler, id)).resolves.toBe('ready');

  expect(openChange).toHaveBeenCalledExactlyOnceWith(
    { jobId: id, round: 1, requestId: request.operationId, previousResultId: resultId },
    expect.any(AbortSignal),
  );

  const completed = await read();

  expect(completed).toMatchObject({ attempt: 2, modelCalls: 2, costMicroUsd: 101 });
  expect(staged.get(completed.resultId!)).toEqual(corrected);
});

it('defers a round without balance, without calling the handler or spending an attempt', async () => {
  const { id, owner, reply, read } = await jobForReview();
  const { resultId } = await read();

  await database.db.update(accounts).set({ availableMicroUsd: 0 }).where(eq(accounts.userId, owner));

  await expect(reply(change(0))).resolves.toBe('applied');

  const handler = vi.fn(ready);

  await expect(runAssistantJob(store, handler, id)).resolves.toBe('ignored');

  expect(handler).not.toHaveBeenCalled();

  await expect(read()).resolves.toMatchObject({ state: 'queued', attempt: 0, modelCalls: 0, resultId });

  await expect(reply({ action: 'confirm', round: 1, operationId: randomUUID() })).resolves.toBe('applied');

  await expect(read()).resolves.toMatchObject({ state: 'confirmed', attempt: 0, resultId, leaseToken: null });
});

it.each(['confirm', 'discard'] as const)(
  'can %s the previous proposal during retry backoff and ignore a pending wake-up',
  async (action) => {
    const { id, owner, reply, read } = await jobForReview();
    const { resultId } = await read();
    const decision = { action, round: 1, operationId: randomUUID() };

    await expect(reply(change(0))).resolves.toBe('applied');

    const lease = await store.claim(id);

    expect(lease).toBeDefined();

    await expect(reply(decision)).resolves.toBe('conflict');

    await expect(store.authorizeModelCall(lease!, randomUUID(), maximum(100))).resolves.toBe('authorized');

    await expect(store.finish(lease!, 'temporary_provider')).resolves.toBe('queued');

    await expect(reply(change(1))).resolves.toBe('conflict');

    await expect(reply({ ...decision, round: 0 })).resolves.toBe('conflict');

    await expect(reply(decision)).resolves.toBe('applied');

    await expect(reply(decision)).resolves.toBe('replayed');

    await database.db
      .update(jobs)
      .set({ nextRunAt: sql`clock_timestamp() - interval '1 second'` })
      .where(eq(jobs.id, id));

    const decided = await read();
    const readLedger = () =>
      database.db.select().from(ledger).where(eq(ledger.jobId, id)).orderBy(ledger.kind, ledger.operationId);
    const entries = await readLedger();
    const reservations = entries.filter(({ kind }) => kind === 1).map(({ operationId }) => operationId);
    const releases = entries.filter(({ kind }) => kind === 4).map(({ operationId }) => operationId);
    const handler = vi.fn(ready);

    expect(decided).toMatchObject({
      state: action === 'confirm' ? 'confirmed' : 'discarded',
      resultId,
      leaseToken: null,
      costMicroUsd: 100,
    });
    expect(reservations).toHaveLength(2);
    expect(releases).toEqual(reservations);

    await expect(runAssistantJob(store, handler, id)).resolves.toBe('ignored');

    expect(handler).not.toHaveBeenCalled();

    await expect(read()).resolves.toEqual(decided);

    await expect(readLedger()).resolves.toEqual(entries);

    await expect(database.db.select().from(accounts).where(eq(accounts.userId, owner))).resolves.toMatchObject([
      { availableMicroUsd: freeGrantMicroUsd - 100 },
    ]);
  },
);

it('records the off-topic code while the last published proposal stays available', async () => {
  const { id, owner, reply, read } = await jobForReview();
  const { resultId } = await read();

  await expect(reply(change(0))).resolves.toBe('applied');

  const outcome = await runAssistantJob(store, async () => ({ state: 'change_off_topic' }), id);

  expect(outcome).toBe('ready');

  await expect(read()).resolves.toMatchObject({ resultId });

  await expect(readJobReview(database.db, owner, id)).resolves.toMatchObject({
    state: 'ready',
    round: 1,
    code: 'assistant_change_off_topic',
  });
});

type Lease = NonNullable<Awaited<ReturnType<AssistantJobStore['claim']>>>;
const finishFailures = ['temporary_network', 'temporary_provider', 'handler_failed', 'time_limit'] as const;
const roundFailures = [
  ...finishFailures.map((code) => ({
    path: `finish with ${code}`,
    code,
    fail: (lease: Lease) => store.finish(lease, code),
  })),
  {
    path: 'model call limit',
    code: 'call_limit',
    fail: async (lease: Lease) => {
      await database.db.update(jobs).set({ modelCalls: jobLimits.modelCalls }).where(eq(jobs.id, lease.id));

      return store.authorizeModelCall(lease, randomUUID(), maximum(1));
    },
  },
  {
    path: 'model cost limit',
    code: 'cost_limit',
    fail: (lease: Lease) => store.authorizeModelCall(lease, randomUUID(), maximum(jobLimits.costMicroUsd)),
  },
  {
    path: 'active deadline on a live lease',
    code: 'time_limit',
    fail: async (lease: Lease) => {
      await database.db
        .update(jobs)
        .set({ runStartedAt: sql`clock_timestamp() - interval '11 minutes'` })
        .where(eq(jobs.id, lease.id));

      return store.renew(lease);
    },
  },
  {
    path: 'sweep of the last crashed attempt',
    code: 'lease_expired',
    fail: async (lease: Lease) => {
      await database.db
        .update(jobs)
        .set({
          runStartedAt: sql`clock_timestamp() - interval '31 seconds'`,
          leaseExpiresAt: sql`clock_timestamp() - interval '1 second'`,
        })
        .where(eq(jobs.id, lease.id));

      return store.sweep();
    },
  },
];

async function startLastAttempt(id: string) {
  await database.db.update(jobs).set({ attempt: jobLimits.attempts }).where(eq(jobs.id, id));

  const lease = await store.claim(id);

  expect(lease).toBeDefined();

  await expect(store.authorizeModelCall(lease!, randomUUID(), maximum(100))).resolves.toBe('authorized');

  return lease!;
}

it.each(roundFailures)('restores the prior proposal after $path in a change round', async ({ code, fail }) => {
  const { id, owner, reply, read } = await jobForReview();
  const { resultId, expiresAt } = await read();

  await expect(reply(change(0))).resolves.toBe('applied');

  const lease = await startLastAttempt(id);

  await fail(lease);

  const restored = await read();

  expect(restored).toMatchObject({ state: 'ready', resultId, expiresAt, failureCode: null, costMicroUsd: 100 });

  await expect(readJobReview(database.db, owner, id)).resolves.toMatchObject({ state: 'ready', round: 1, code });

  await expect(store.finish(lease, 'ready')).resolves.toBe(false);

  await expect(store.recordStep(lease, lease.nextStep)).resolves.toBe(false);

  await expect(read()).resolves.toEqual(restored);

  await expect(reply({ action: 'confirm', round: 1, operationId: randomUUID() })).resolves.toBe('applied');

  await expect(read()).resolves.toMatchObject({ state: 'confirmed', resultId, expiresAt });
});

it.each(roundFailures)('keeps a first-run job failed after $path', async ({ code, fail }) => {
  const { id, read } = await createJob();
  const lease = await startLastAttempt(id);

  await fail(lease);

  await expect(read()).resolves.toMatchObject({ state: 'failed', failureCode: code, changeCode: null, resultId: null });
});

it.each(['finish', 'sweep'] as const)('honors the job expiry over an exhausted active deadline on %s', async (path) => {
  const { id, owner, reply, read } = await jobForReview();

  await expect(reply(change(0))).resolves.toBe('applied');

  const lease = await startLastAttempt(id);

  await database.db
    .update(jobs)
    .set({
      createdAt: sql`clock_timestamp() - interval '2 days'`,
      runStartedAt: sql`clock_timestamp() - interval '11 minutes'`,
      expiresAt: sql`clock_timestamp() - interval '1 second'`,
    })
    .where(eq(jobs.id, id));

  if (path === 'sweep') {
    await store.sweep();
  } else {
    await expect(store.finish(lease, 'handler_failed')).resolves.toBe(false);
  }

  await expect(read()).resolves.toMatchObject({ state: 'expired', failureCode: null, changeCode: null });

  await expect(readJobReview(database.db, owner, id)).resolves.toMatchObject({
    state: 'expired',
    round: 1,
    code: null,
  });

  await expect(reply({ action: 'confirm', round: 1, operationId: randomUUID() })).resolves.toBe('conflict');
});

it.each(['confirm', 'discard'] as const)(
  'can %s the previous proposal while a change waits for the app',
  async (action) => {
    const { id, owner, reply, read } = await jobForReview();
    const { resultId, expiresAt } = await read();

    await expect(reply(change(0))).resolves.toBe('applied');

    await expect(runAssistantJob(store, async () => ({ state: 'waiting_app' }), id)).resolves.toBe('waiting_app');

    await expect(reply(change(1))).resolves.toBe('conflict');

    const decision = { action, round: 1, operationId: randomUUID() };

    await expect(reply({ ...decision, round: 0 })).resolves.toBe('conflict');

    await expect(reply(decision)).resolves.toBe('applied');

    await expect(reply(decision)).resolves.toBe('replayed');

    await expect(store.resume(owner, id)).resolves.toBe(false);

    await expect(read()).resolves.toMatchObject({
      state: action === 'confirm' ? 'confirmed' : 'discarded',
      resultId,
      expiresAt,
    });
  },
);

it.each(['confirm', 'discard'] as const)(
  'requires a previous proposal to %s while queued or waiting for the app',
  async (action) => {
    const { id, reply, read } = await createJob();
    const decision = { action, round: 0, operationId: randomUUID() };

    await expect(reply(decision)).resolves.toBe('conflict');

    await expect(runAssistantJob(store, async () => ({ state: 'waiting_app' }), id)).resolves.toBe('waiting_app');

    await expect(reply(decision)).resolves.toBe('conflict');

    await expect(read()).resolves.toMatchObject({ state: 'waiting_app', resultId: null });
  },
);
