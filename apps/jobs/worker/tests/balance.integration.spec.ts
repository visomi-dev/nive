import { randomUUID } from 'node:crypto';

import {
  AssistantJobStore,
  readAssistantBalance,
  runAssistantJob,
  type ModelCallMaximum,
  type ModelUsage,
} from '@nive/backend-assistant';
import { createAssistantJobHandler, type AssistantModel, type ModelResponse } from '@nive/backend-assistant/agent';
import { assistantBalanceSchema, assistantSchema, createDatabase } from '@visomi-stack/backend-db';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { inventedBudget, maximum, syntheticGrant, usage, verifiedAssistantUser } from './support/assistant-budget';

const {
  assistantBalanceAccounts: accounts,
  assistantBalanceLedger: ledger,
  assistantBalanceMonths: months,
} = assistantBalanceSchema;
const { freeGrantMicroUsd, monthlyModelCapMicroUsd } = assistantBalanceSchema;
const { assistantJobs: jobs, jobLimits } = assistantSchema;

let fixture: Awaited<ReturnType<typeof testPostgres>> | undefined;
let database: ReturnType<typeof createDatabase>;
let store: AssistantJobStore;
const report = vi.fn();
const expires = () => new Date(Date.now() + 3_600_000);

beforeAll(async () => {
  const isolated = await testPostgres();

  fixture = isolated;
  database = createDatabase(isolated.url);
  store = new AssistantJobStore(database.db, inventedBudget, report);
});

beforeEach(async () => {
  await database.pool.query('DELETE FROM auth_users');

  await database.pool.query('TRUNCATE assistant_grant_emails, assistant_balance_months');

  report.mockClear();
});

afterAll(async () => {
  try {
    await database?.close();
  } finally {
    await fixture?.stop();
  }
});

async function fundedUser() {
  const id = await verifiedAssistantUser(database);

  await syntheticGrant(database.db, id);

  return id;
}

function balance(userId: string) {
  return readAssistantBalance(database.db, userId, inventedBudget);
}

async function claim(id: string) {
  const lease = await store.claim(id);

  if (!lease) {
    throw new Error('expected_synthetic_lease');
  }

  return lease;
}

async function pay(lease: Awaited<ReturnType<typeof claim>>, limit: ModelCallMaximum, actual: ModelUsage) {
  const callId = randomUUID();

  await expect(store.authorizeModelCall(lease, callId, limit)).resolves.toBe('authorized');

  await expect(store.settleModelCall(lease, callId, actual)).resolves.toBe(true);

  return callId;
}

async function elapsed(id: string) {
  await database.pool.query(
    "UPDATE assistant_jobs SET next_run_at = clock_timestamp() - interval '1 ms' WHERE id = $1",
    [id],
  );
}

it('reserves the whole job before either competing job can spend the last available balance', async () => {
  const owner = await fundedUser();

  await database.db
    .update(accounts)
    .set({ availableMicroUsd: jobLimits.costMicroUsd })
    .where(eq(accounts.userId, owner));

  const first = await store.create(owner, expires());
  const second = await store.create(owner, expires());
  const [lease, competing] = await Promise.all([claim(first), store.claim(second)]);

  expect(competing).toBeUndefined();

  await expect(balance(owner)).resolves.toEqual({ availableMicroUsd: 0, fits: false });

  await pay(lease, maximum(jobLimits.costMicroUsd), usage(jobLimits.costMicroUsd));

  await store.finish(lease, 'ready');

  await expect(store.claim(second)).resolves.toBeUndefined();

  await expect(database.db.select().from(jobs).where(eq(jobs.id, second))).resolves.toMatchObject([
    { state: 'queued', attempt: 0 },
  ]);

  await expect(
    database.db.update(accounts).set({ availableMicroUsd: -1 }).where(eq(accounts.userId, owner)),
  ).rejects.toMatchObject({ cause: { code: '23514', constraint: 'assistant_balance_nonnegative' } });
});

const success: ModelResponse = {
  stopReason: 'complete',
  result: { version: 1, entries: [], questions: [], warnings: [], documents: [{ status: 'read' }] },
  usage: { inputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 20, outputTokens: 10 },
};
const successCharge = 42;

function fakeJob(call: AssistantModel['call']) {
  return createAssistantJobHandler({
    openDocument: async () => ({ mediaType: 'text/csv', bytes: new Uint8Array() }),
    toolsFor: () => [],
    createModel: () => ({ call }),
    sink: vi.fn(),
  });
}

async function modelEntries(id: string) {
  const entries = await database.db.select().from(ledger).where(eq(ledger.jobId, id)).orderBy(asc(ledger.kind));

  return {
    authorizations: entries.filter(({ kind }) => kind === 2),
    settlements: entries.filter(({ kind }) => kind === 3),
  };
}

it.each([usage(30), null])(
  'recovers from a fake model failure with usage %j and accounts for both calls',
  async (reportedUsage) => {
    const owner = await fundedUser();
    const id = await store.create(owner, expires());
    const call = vi
      .fn<AssistantModel['call']>()
      .mockResolvedValueOnce({ stopReason: 'temporary_provider', usage: reportedUsage })
      .mockResolvedValueOnce(success);
    const handler = fakeJob(call);

    await expect(runAssistantJob(store, handler, id)).resolves.toBe('queued');

    const {
      authorizations: [first],
    } = await modelEntries(id);
    const firstCharge = reportedUsage ? 30 : first.amountMicroUsd;

    await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: freeGrantMicroUsd - firstCharge });

    await elapsed(id);

    await expect(runAssistantJob(store, handler, id)).resolves.toBe('ready');

    const { authorizations, settlements } = await modelEntries(id);
    const retry = authorizations.find(({ operationId }) => operationId !== first.operationId);
    const expectedTotal = firstCharge + successCharge;

    expect(call).toHaveBeenCalledTimes(2);
    expect(authorizations).toHaveLength(2);
    expect(retry?.leaseToken).not.toBe(first.leaseToken);
    expect(settlements).toHaveLength(reportedUsage ? 2 : 1);
    expect(settlements).toContainEqual(
      expect.objectContaining({ operationId: retry?.operationId, amountMicroUsd: successCharge }),
    );

    await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: freeGrantMicroUsd - expectedTotal });

    await expect(database.db.select().from(jobs).where(eq(jobs.id, id))).resolves.toMatchObject([
      { state: 'ready', modelCalls: 2, costMicroUsd: expectedTotal, nextStep: 2 },
    ]);
  },
);

async function expireLease(id: string) {
  await database.pool.query(
    `UPDATE assistant_jobs SET run_started_at = clock_timestamp() - interval '31 seconds',
      lease_expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
    [id],
  );
}

it('retains the interrupted model maximum and settles the successful retry on a new lease', async () => {
  const owner = await fundedUser();
  const id = await store.create(owner, expires());
  let deliver!: (reply: ModelResponse) => void;
  const pending = new Promise<ModelResponse>((resolve) => {
    deliver = resolve;
  });
  const call = vi.fn<AssistantModel['call']>().mockReturnValueOnce(pending).mockResolvedValueOnce(success);
  const handler = fakeJob(call);
  const interrupted = runAssistantJob(store, handler, id);

  try {
    await expect.poll(() => call.mock.calls.length, { timeout: 5_000 }).toBe(1);

    await expireLease(id);

    await store.sweep();

    await elapsed(id);

    await expect(runAssistantJob(store, handler, id)).resolves.toBe('ready');
  } finally {
    deliver(success);

    await expect(interrupted).resolves.toBe('interrupted');
  }

  const { authorizations, settlements } = await modelEntries(id);
  const [settled] = settlements;
  const abandoned = authorizations.find(({ operationId }) => operationId !== settled.operationId);

  if (!abandoned) {
    throw new Error('expected_abandoned_authorization');
  }

  const expectedTotal = abandoned.amountMicroUsd + successCharge;

  expect(call).toHaveBeenCalledTimes(2);
  expect(authorizations).toHaveLength(2);
  expect(settlements).toHaveLength(1);
  expect(settled).toMatchObject({ amountMicroUsd: successCharge });

  await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: freeGrantMicroUsd - expectedTotal });

  await expect(database.db.select().from(jobs).where(eq(jobs.id, id))).resolves.toMatchObject([
    { state: 'ready', attempt: 2, modelCalls: 2, costMicroUsd: expectedTotal },
  ]);
});

it.each([
  {
    outputRate: 1_000_000,
    attempt: jobLimits.attempts,
    failureCode: 'temporary_network',
    modelCalls: jobLimits.attempts,
  },
  { outputRate: 20_000_000, attempt: 2, failureCode: 'cost_limit', modelCalls: 1 },
])('stops repeated model failures at $failureCode within the job and balance limits', async (expected) => {
  const owner = await fundedUser();
  const budget = {
    ...inventedBudget,
    prices: {
      standard: { ...inventedBudget.prices.standard, outputTokens: expected.outputRate },
      high: { ...inventedBudget.prices.high, outputTokens: Math.max(2_000_000, expected.outputRate) },
    },
  };
  const limited = new AssistantJobStore(database.db, budget);
  const id = await limited.create(owner, expires());
  const call = vi.fn<AssistantModel['call']>().mockResolvedValue({ stopReason: 'temporary_network', usage: null });
  const handler = fakeJob(call);

  await database.db
    .update(accounts)
    .set({ availableMicroUsd: jobLimits.costMicroUsd })
    .where(eq(accounts.userId, owner));

  for (let attempt = 1; attempt <= expected.attempt; attempt++) {
    await elapsed(id);

    await runAssistantJob(limited, handler, id);
  }

  const { authorizations, settlements } = await modelEntries(id);
  const charged = authorizations.reduce((total, { amountMicroUsd }) => total + amountMicroUsd, 0);

  expect(call).toHaveBeenCalledTimes(expected.modelCalls);
  expect(authorizations).toHaveLength(expected.modelCalls);
  expect(settlements).toHaveLength(0);
  expect(charged).toBeGreaterThan(0);
  expect(charged).toBeLessThanOrEqual(jobLimits.costMicroUsd);

  await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: jobLimits.costMicroUsd - charged });

  await expect(database.db.select().from(jobs).where(eq(jobs.id, id))).resolves.toMatchObject([
    {
      state: 'failed',
      attempt: expected.attempt,
      failureCode: expected.failureCode,
      modelCalls: expected.modelCalls,
      costMicroUsd: charged,
    },
  ]);
});

it('retains the first maximum after a crash, charges the retry, and settles a duplicate only once', async () => {
  const owner = await fundedUser();
  const id = await store.create(owner, expires());
  const previous = await claim(id);
  const first = randomUUID();

  await expect(store.authorizeModelCall(previous, first, maximum(90))).resolves.toBe('authorized');

  await expect(store.authorizeModelCall(previous, first, maximum(90))).resolves.toBe('already_authorized');

  // The fake answer is lost before the settlement transaction.
  await expireLease(id);

  await store.sweep();

  await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: freeGrantMicroUsd - 90 });

  await expect(store.settleModelCall(previous, first, usage(30))).resolves.toBe(false);

  await elapsed(id);

  const resumed = await claim(id);
  const retry = await pay(resumed, maximum(90), usage(30));

  await expect(store.settleModelCall(resumed, retry, usage(30))).resolves.toBe(true);

  await expect(store.finish(resumed, 'ready')).resolves.toBe('ready');

  await expect(store.finish(resumed, 'ready')).resolves.toBe(false);

  await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: freeGrantMicroUsd - 120 });

  await expect(database.db.select().from(jobs).where(eq(jobs.id, id))).resolves.toMatchObject([
    { modelCalls: 2, costMicroUsd: 120 },
  ]);

  await expect(
    database.db.select().from(ledger).where(eq(ledger.operationId, retry)).orderBy(asc(ledger.kind)),
  ).resolves.toMatchObject([
    { amountMicroUsd: 90, inputTokens: 90 },
    { amountMicroUsd: 30, inputTokens: 30 },
  ]);

  await expect(database.db.select().from(months)).resolves.toMatchObject([{ modelMicroUsd: 120 }]);

  await expect(database.db.delete(ledger).where(eq(ledger.operationId, retry))).rejects.toMatchObject({
    cause: { code: '55000' },
  });
});

it('rejects a cheap cached split above the authorized total input', async () => {
  const owner = await fundedUser();
  const id = await store.create(owner, expires());
  const lease = await claim(id);
  const callId = randomUUID();

  await expect(store.authorizeModelCall(lease, callId, maximum(10))).resolves.toBe('authorized');

  await expect(store.settleModelCall(lease, callId, { ...usage(2), cacheReadTokens: 9 })).rejects.toThrow(
    'assistant_call_usage_exceeded',
  );

  await expect(store.settleModelCall(lease, callId, { ...usage(2), cacheReadTokens: 8 })).resolves.toBe(true);
});

it('ignores the previous UTC month and waits at the current cap without counting an attempt', async () => {
  const owner = await fundedUser();
  const other = await fundedUser();

  await database.pool.query(`INSERT INTO assistant_balance_months (month, model_micro_usd) VALUES
    ((date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC') - interval '1 month')::date, ${monthlyModelCapMicroUsd}),
    (date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date, ${monthlyModelCapMicroUsd - jobLimits.costMicroUsd})`);

  await expect(balance(owner)).resolves.toMatchObject({ fits: true });

  const first = await store.create(owner, expires());
  const second = await store.create(other, expires());
  const leases = await Promise.all([store.claim(first), store.claim(second)]);
  const [lease] = leases.filter((item) => item !== undefined);

  expect(leases.filter(Boolean)).toHaveLength(1);

  await store.sweep();

  expect(report).not.toHaveBeenCalled();

  await pay(lease, maximum(jobLimits.costMicroUsd), usage(jobLimits.costMicroUsd));

  await store.finish(lease, 'ready');

  const waiting = lease.id === first ? second : first;

  await elapsed(waiting);

  await expect(store.claim(waiting)).resolves.toBeUndefined();

  await Promise.all([store.sweep(), store.sweep()]);

  expect(report).toHaveBeenCalledExactlyOnceWith();

  await expect(database.db.select().from(jobs).where(eq(jobs.id, waiting))).resolves.toMatchObject([
    { state: 'queued', attempt: 0 },
  ]);
});

it('accounts for server time separately and restores unused reserved time', async () => {
  const owner = await fundedUser();
  const other = await fundedUser();
  const limited = new AssistantJobStore(database.db, { ...inventedBudget, monthlyServerMs: jobLimits.activeMs });
  const first = await limited.create(owner, expires());
  const second = await limited.create(other, expires());
  const lease = await limited.claim(first);

  if (!lease) {
    throw new Error('expected_synthetic_lease');
  }

  await expect(limited.claim(second)).resolves.toBeUndefined();

  await limited.finish(lease, 'ready');

  const [usageMonth] = await database.db.select().from(months);
  const [finished] = await database.db.select().from(jobs).where(eq(jobs.id, first));

  expect(usageMonth.serverMs).toBe(finished.activeMs);
  expect(usageMonth.modelMicroUsd).toBe(0);

  await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: freeGrantMicroUsd });
});

it('grants once per verified account and normalized email across deletion and reopening', async () => {
  const email = 'synthetic-grant@example.test';
  const owner = await verifiedAssistantUser(database, email);

  await database.pool.query('UPDATE auth_users SET email_verified_at = NULL WHERE id = $1', [owner]);

  await expect(syntheticGrant(database.db, owner)).resolves.toBe(false);

  await database.pool.query('UPDATE auth_users SET email_verified_at = now() WHERE id = $1', [owner]);

  const grants = await Promise.all([syntheticGrant(database.db, owner), syntheticGrant(database.db, owner)]);

  expect(grants.filter(Boolean)).toHaveLength(1);

  await database.pool.query('DELETE FROM auth_users WHERE id = $1', [owner]);

  const reopened = await verifiedAssistantUser(database, email);

  await expect(syntheticGrant(database.db, reopened)).resolves.toBe(false);

  await expect(balance(reopened)).resolves.toEqual({ availableMicroUsd: 0, fits: false });

  await expect(database.db.select().from(ledger)).resolves.toEqual([]);

  await expect(database.db.select().from(assistantBalanceSchema.assistantGrantEmails)).resolves.toHaveLength(1);
});

it.each([670, 706])('matches a generated balance oracle for seed %s', async (initialSeed) => {
  const owner = await fundedUser();
  let remaining = freeGrantMicroUsd;
  let seed = initialSeed;

  while (remaining >= jobLimits.costMicroUsd) {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    const actual = 50_000 + (seed % 50_001);
    const id = await store.create(owner, expires());
    const lease = await claim(id);

    await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: remaining - jobLimits.costMicroUsd });

    await pay(lease, maximum(jobLimits.costMicroUsd), usage(actual));

    await store.finish(lease, 'ready');

    remaining -= actual;
    expect(remaining).toBeGreaterThanOrEqual(0);

    await expect(balance(owner)).resolves.toMatchObject({ availableMicroUsd: remaining });
  }

  const rejectedJob = await store.create(owner, expires());

  await expect(store.claim(rejectedJob)).resolves.toBeUndefined();
});
