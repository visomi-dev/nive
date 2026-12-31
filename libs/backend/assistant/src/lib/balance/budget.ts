import { assistantBalanceSchema, assistantSchema, authSchema, type Database } from '@visomi-stack/backend-db';
import { and, eq, gte, isNotNull, lt, sql } from 'drizzle-orm';

import {
  maximumModelCharge,
  modelCharge,
  withinModelBounds,
  type AssistantBudget,
  type ModelCallMaximum,
  type ModelUsage,
} from './prices';

const {
  assistantBalanceAccounts: accounts,
  assistantBalanceLedger: ledger,
  assistantBalanceMonths: months,
} = assistantBalanceSchema;
const { assistantJobs: jobs, jobLimits } = assistantSchema;
const { users } = authSchema;
const { monthlyModelCapMicroUsd } = assistantBalanceSchema;

export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Job = typeof jobs.$inferSelect;
type Month = typeof months.$inferSelect;
type MonthWindow = ReturnType<typeof utcBudgetMonth>;

const reserve = 1;
const authorize = 2;
const settle = 3;
const release = 4;

export async function databaseTime(tx: Transaction | Database) {
  const { rows } = await tx.execute<{ ms: number }>(
    sql`SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision AS ms`,
  );

  return rows[0].ms;
}

export function utcBudgetMonth(at: number) {
  const start = new Date(at);

  start.setUTCDate(1);
  start.setUTCHours(0, 0, 0, 0);

  const end = new Date(start);

  end.setUTCMonth(start.getUTCMonth() + 1);

  return { key: start.toISOString().slice(0, 10), start, end };
}

async function availableBalance(tx: Transaction, userId: string, lock = false) {
  const query = tx
    .select({ amount: accounts.availableMicroUsd })
    .from(accounts)
    .innerJoin(users, eq(users.id, accounts.userId))
    .where(and(eq(accounts.userId, userId), isNotNull(users.emailVerifiedAt)));
  const [account] = await (lock ? query.for('update', { of: accounts }) : query);

  return account?.amount;
}

async function modelHeld(tx: Transaction, window: MonthWindow) {
  const [result] = await tx
    .select({
      amount: sql<number>`coalesce(sum(${jobLimits.costMicroUsd}::integer - ${jobs.costMicroUsd}), 0)`.mapWith(Number),
    })
    .from(jobs)
    .innerJoin(ledger, and(eq(ledger.operationId, jobs.leaseToken), eq(ledger.kind, reserve)))
    .where(and(eq(jobs.state, 'running'), gte(jobs.runStartedAt, window.start), lt(jobs.runStartedAt, window.end)));

  return result.amount;
}

function capacity(
  budget: AssistantBudget,
  month: Pick<Month, 'modelMicroUsd' | 'serverMs'>,
  held: number,
  cost: number,
  timeMs: number,
) {
  if (month.modelMicroUsd >= monthlyModelCapMicroUsd || month.modelMicroUsd + cost > monthlyModelCapMicroUsd) {
    return 'model_cap';
  }

  if (month.modelMicroUsd + cost + held > monthlyModelCapMicroUsd) {
    return 'model_held';
  }

  if (month.serverMs + timeMs > budget.monthlyServerMs) {
    return 'server_cap';
  }

  return 'fits';
}

export async function readAssistantBalance(db: Database, userId: string, budget: AssistantBudget) {
  const read = db.transaction(
    async (tx) => {
      const at = await databaseTime(tx);
      const window = utcBudgetMonth(at);
      const balance = await availableBalance(tx, userId);
      const availableMicroUsd = balance ?? 0;
      const [month] = await tx.select().from(months).where(eq(months.month, window.key));
      const held = await modelHeld(tx, window);
      const status = capacity(
        budget,
        month ?? { modelMicroUsd: 0, serverMs: 0 },
        held,
        jobLimits.costMicroUsd,
        jobLimits.activeMs,
      );
      const fits =
        availableMicroUsd >= jobLimits.costMicroUsd &&
        status === 'fits' &&
        at + jobLimits.activeMs < window.end.getTime();

      return { availableMicroUsd, fits };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );

  return read.catch(() => {
    throw new Error('assistant_balance_read_failed');
  });
}

async function lockMonth(tx: Transaction, key: string) {
  const [month] = await tx.select().from(months).where(eq(months.month, key)).for('update');

  return month;
}

async function markNotice(tx: Transaction, month: Month) {
  if (month.notice === 0) {
    await tx.update(months).set({ notice: 1 }).where(eq(months.month, month.month));
  }
}

export async function takeMonthlyCapNotices(db: Database) {
  // Claim before reporting, since the telemetry sink cannot deduplicate across processes.
  return db.update(months).set({ notice: 2 }).where(eq(months.notice, 1)).returning({ month: months.month });
}

function entry(
  job: Job,
  operationId: string,
  kind: typeof reserve | typeof authorize | typeof settle | typeof release,
) {
  return { operationId, kind, jobId: job.id, userId: job.userId, leaseToken: job.leaseToken };
}

async function changeBalance(tx: Transaction, userId: string, delta: number) {
  await tx
    .update(accounts)
    .set({ availableMicroUsd: sql`${accounts.availableMicroUsd} + ${delta}` })
    .where(eq(accounts.userId, userId));
}

export async function reserveRun(tx: Transaction, job: Job, token: string, budget: AssistantBudget, initialAt: number) {
  const window = utcBudgetMonth(initialAt);
  const cost = jobLimits.costMicroUsd - job.costMicroUsd;
  const timeMs = jobLimits.activeMs - job.activeMs;

  await tx.insert(months).values({ month: window.key }).onConflictDoNothing();

  const month = await lockMonth(tx, window.key);
  const balance = await availableBalance(tx, job.userId, true);
  const at = await databaseTime(tx);

  if (at >= job.expiresAt.getTime() || at < job.nextRunAt.getTime() || at < window.start.getTime()) {
    return {};
  }

  if (at + timeMs >= window.end.getTime()) {
    return { waitUntil: window.end };
  }

  if (balance === undefined || balance < cost) {
    return { waitUntil: new Date(at + 10_000) };
  }

  const held = await modelHeld(tx, window);
  const status = capacity(budget, month, held, cost, timeMs);

  if (status !== 'fits') {
    if (status === 'model_cap') {
      await markNotice(tx, month);
    }

    return { waitUntil: new Date(Math.min(at + 10_000, window.end.getTime())) };
  }

  await changeBalance(tx, job.userId, -cost);

  await tx.insert(ledger).values({
    ...entry({ ...job, leaseToken: token }, token, reserve),
    amountMicroUsd: cost,
    at: new Date(at),
  });

  // Reserving server time in the anonymous aggregate also covers deletion during an active run.
  await tx
    .update(months)
    .set({ serverMs: month.serverMs + timeMs })
    .where(eq(months.month, month.month));

  return { at };
}

async function runReservation(tx: Transaction, job: Job) {
  const [reservation] = await tx
    .select({ at: ledger.at })
    .from(ledger)
    .where(and(eq(ledger.operationId, job.leaseToken!), eq(ledger.kind, reserve)));

  return reservation;
}

export async function releaseRun(tx: Transaction, job: Job, activeMs: number) {
  if (!job.leaseToken) {
    return;
  }

  const reservation = await runReservation(tx, job);

  if (!reservation) {
    // A lease already held when this migration is applied may have no balance reservation.
    return;
  }

  const month = await lockMonth(tx, utcBudgetMonth(reservation.at.getTime()).key);
  const unused = jobLimits.costMicroUsd - job.costMicroUsd;

  await changeBalance(tx, job.userId, unused);

  await tx
    .insert(ledger)
    .values({ ...entry(job, job.leaseToken, release), amountMicroUsd: unused, at: sql`clock_timestamp()` });

  await tx
    .update(months)
    .set({ serverMs: month.serverMs - (jobLimits.activeMs - activeMs) })
    .where(eq(months.month, month.month));
}

export async function authorizeCall(
  tx: Transaction,
  job: Job,
  budget: AssistantBudget,
  callId: string,
  limit: ModelCallMaximum,
) {
  const reservation = await runReservation(tx, job);

  if (!reservation) {
    return { status: 'lease_lost' } as const;
  }

  const { cost, maximum } = maximumModelCharge(budget.prices, limit);
  const month = await lockMonth(tx, utcBudgetMonth(reservation.at.getTime()).key);
  const [existing] = await tx
    .select({ id: ledger.operationId })
    .from(ledger)
    .where(and(eq(ledger.operationId, callId), eq(ledger.kind, authorize)));
  const at = await databaseTime(tx);

  if (
    at >= job.leaseExpiresAt!.getTime() ||
    at >= job.expiresAt.getTime() ||
    at - job.runStartedAt!.getTime() >= jobLimits.activeMs - job.activeMs
  ) {
    return { status: 'lease_lost' } as const;
  }

  if (existing) {
    return { status: 'already_authorized' } as const;
  }

  if (job.modelCalls >= jobLimits.modelCalls) {
    return { status: 'call_limit' } as const;
  }

  if (cost > BigInt(jobLimits.costMicroUsd - job.costMicroUsd)) {
    return { status: 'cost_limit' } as const;
  }

  const amount = Number(cost);
  const [inserted] = await tx
    .insert(ledger)
    .values({
      ...entry(job, callId, authorize),
      inputTokens: maximum.totalInputTokens,
      outputTokens: maximum.outputTokens,
      at: new Date(at),
      amountMicroUsd: amount,
    })
    .onConflictDoNothing()
    .returning({ id: ledger.operationId });

  if (!inserted) {
    return { status: 'already_authorized' } as const;
  }

  const modelMicroUsd = month.modelMicroUsd + amount;

  await tx.update(months).set({ modelMicroUsd }).where(eq(months.month, month.month));

  if (modelMicroUsd === monthlyModelCapMicroUsd) {
    await markNotice(tx, month);
  }

  return { status: 'authorized', amount } as const;
}

export async function settleCall(
  tx: Transaction,
  job: Job,
  budget: AssistantBudget,
  callId: string,
  actual: ModelUsage,
) {
  const [authorization] = await tx
    .select()
    .from(ledger)
    .where(and(eq(ledger.operationId, callId), eq(ledger.kind, authorize), eq(ledger.leaseToken, job.leaseToken!)));

  if (!authorization) {
    throw new Error('assistant_call_not_authorized');
  }

  const { usage, cost } = modelCharge(budget.prices, actual);
  // Summing also reads authorizations that recorded separate bucket bounds.
  const maximum = {
    totalInputTokens: authorization.inputTokens + authorization.cacheReadTokens + authorization.cacheWriteTokens,
    outputTokens: authorization.outputTokens,
  };

  if (!withinModelBounds(usage, maximum) || cost > BigInt(authorization.amountMicroUsd)) {
    throw new Error('assistant_call_usage_exceeded');
  }

  const [settlement] = await tx
    .insert(ledger)
    .values({ ...entry(job, callId, settle), ...usage, amountMicroUsd: Number(cost), at: sql`clock_timestamp()` })
    .onConflictDoNothing()
    .returning({ id: ledger.operationId });

  if (!settlement) {
    return 0;
  }

  const savings = authorization.amountMicroUsd - Number(cost);
  const month = utcBudgetMonth(job.runStartedAt!.getTime()).key;

  await tx
    .update(months)
    .set({ modelMicroUsd: sql`${months.modelMicroUsd} - ${savings}` })
    .where(eq(months.month, month));

  return savings;
}
