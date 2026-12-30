import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AssistantJobStore, documentPartKey, documentsForJob } from '@nive/backend-assistant';
import { type assistantSchema, createDatabase, documentSchema, type DatabaseResource } from '@visomi-stack/backend-db';
import { createPrivateObjects, type PrivateObjects } from '@visomi-stack/backend-shared';
import { runTestCompose, testPostgres } from '@visomi-stack/dev-testing/postgres';
import { testBackupS3 } from '@visomi-stack/dev-testing/s3';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { it, vi } from 'vitest';

import {
  inventedBudget,
  inventedBudgetEnvironment,
  syntheticGrant,
  verifiedAssistantUser,
} from './support/assistant-budget';
import {
  inspectPostgres,
  inspectRedis,
  inspectWorker,
  IsolationFailure,
  markerAudit,
  proveDetector,
  requireIsolation,
} from './support/assistant-isolation-audit';
import { waitForRecovery } from './support/assistant-isolation-recovery';
import type { Fault, WorkerMessage } from './support/assistant-isolation-worker';

const { documents, assistantJobDocuments } = documentSchema;
const workerEntry = fileURLToPath(new URL('./support/assistant-isolation-worker.ts', import.meta.url));
const tsconfig = fileURLToPath(new URL('../../../../tsconfig.base.json', import.meta.url));
const sizes = [
  { size: 'small', people: 2, jobsPerPerson: 3 },
  { size: 'large', people: 50, jobsPerPerson: 40 },
];
const size = process.env.ASSISTANT_ISOLATION_SIZE === 'large' ? 'large' : 'small';

function marker() {
  return `vis673_${randomUUID().replaceAll('-', '')}`;
}

async function seed(database: DatabaseResource, objects: PrivateObjects, people: number, jobsPerPerson: number) {
  const store = new AssistantJobStore(database.db, inventedBudget);
  const expiresAt = new Date(Date.now() + 3_600_000);
  const records = [];

  for (let person = 0; person < people; person++) {
    const userId = await verifiedAssistantUser(database);
    const source = { document: marker(), result: marker(), error: marker() };
    const bytes = Buffer.from(JSON.stringify(source));
    const [document] = await database.db
      .insert(documents)
      .values({ userId, state: 'ready', ciphertextBytes: bytes.length, receivedBytes: bytes.length })
      .returning();

    await objects.put(documentPartKey(document, 1), bytes);

    await syntheticGrant(database.db, userId);

    const { parts } = await store.createBatch(userId, jobsPerPerson, expiresAt);
    const jobIds = parts.sort((a, b) => a.part! - b.part!).map(({ id }) => id);

    await database.db
      .insert(assistantJobDocuments)
      .values(jobIds.map((jobId) => ({ userId, jobId, documentId: document.id })));

    records.push({ userId, document, source, jobIds });
  }

  await database.pool.query('UPDATE assistant_jobs SET next_run_at = expires_at');

  return records;
}

type Person = Awaited<ReturnType<typeof seed>>[number];
type Audit = ReturnType<typeof markerAudit>;

async function rejection(audit: Audit, attempt: () => Promise<unknown>) {
  try {
    await attempt();
  } catch (error) {
    const details = error instanceof Error ? Object.getOwnPropertyDescriptors(error) : error;

    audit.inspect('error', JSON.stringify(details));

    return error;
  }

  throw new IsolationFailure('A cross-owner document operation succeeded');
}

async function checkDocumentBoundary(
  database: DatabaseResource,
  objects: PrivateObjects,
  owner: Person,
  other: Person,
  audit: Audit,
) {
  const [jobId] = owner.jobIds;
  const readDocuments = () => documentsForJob(database.db, objects, jobId);
  const initial = readDocuments();
  const { value: staleHandle } = await initial.next();

  await initial.return(undefined);

  requireIsolation(staleHandle, 'Missing authorized document handle');

  await database.db.delete(assistantJobDocuments).where(eq(assistantJobDocuments.jobId, jobId));

  for (const [userId, constraint] of [
    [owner.userId, 'assistant_job_documents_document_owner_fk'],
    [other.userId, 'assistant_job_documents_job_owner_fk'],
  ]) {
    const error = await rejection(audit, () =>
      database.pool.query('INSERT INTO assistant_job_documents (job_id, user_id, document_id) VALUES ($1, $2, $3)', [
        jobId,
        userId,
        other.document.id,
      ]),
    );
    const databaseError = error as { code?: string; constraint?: string };

    requireIsolation(
      databaseError.code === '23503' && databaseError.constraint === constraint,
      'Unexpected document ownership error',
    );
  }

  const crossed = readDocuments();
  const { done } = await crossed.next();

  await crossed.return(undefined);

  requireIsolation(done, 'Document service returned a cross-owner handle');
  const error = await rejection(audit, async () => {
    const result = await staleHandle.open()[Symbol.asyncIterator]().next();

    requireIsolation(result.done, 'Document service returned bytes from a revoked handle');
  });

  requireIsolation(
    error instanceof Error && error.message === 'document_unavailable',
    'Unexpected document service error',
  );

  await database.db
    .insert(assistantJobDocuments)
    .values({ userId: owner.userId, jobId, documentId: owner.document.id });
}

function startWorker(telemetryDir: string, environment: NodeJS.ProcessEnv) {
  const child = fork(workerEntry, [], {
    env: {
      ...environment,
      ...inventedBudgetEnvironment,
      NODE_ENV: 'test',
      ASSISTANT_JOBS: 'on',
      ISOLATION_TELEMETRY_DIR: telemetryDir,
      TSX_TSCONFIG_PATH: tsconfig,
      TSX_DISABLE_CACHE: '1',
    },
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const messages: WorkerMessage[] = [];
  const closed = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on('error', () => undefined);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });

  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => stdout.push(chunk));
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));
  child.on('message', (message: WorkerMessage) => messages.push(message));

  return { child, stdout, stderr, messages, closed, telemetryDir };
}

type Worker = ReturnType<typeof startWorker>;

async function stopWorker(worker: Worker, signal: NodeJS.Signals) {
  worker.child.kill(signal);
  const timeout = setTimeout(() => worker.child.kill('SIGKILL'), 16_000);
  const status = await worker.closed.finally(() => clearTimeout(timeout));

  requireIsolation(signal === 'SIGKILL' ? status.signal === 'SIGKILL' : status.code === 0, 'Unexpected worker exit');
}

function checkResults(people: readonly Person[], workers: readonly Worker[], audit: Audit) {
  const byJob = new Map(people.flatMap((person) => person.jobIds.map((id) => [id, person] as const)));
  const delivered = new Set();
  const failures = new Set();

  for (const event of workers.flatMap(({ messages }) => messages)) {
    const person = byJob.get(event.jobId);

    requireIsolation(person, 'Worker reported an unknown job');

    if (event.kind === 'error-injected') {
      failures.add(event.jobId);
    } else if (event.kind === 'result') {
      const result = JSON.stringify(event.proposal);

      audit.inspect('result', result, person.source.document);
      requireIsolation(!delivered.has(event.jobId), 'Duplicate result handoff');
      requireIsolation(event.jobId !== person.jobIds.at(-1), 'Failed job handed off a result');
      requireIsolation(
        result.includes(person.source.document) && result.includes(person.source.result),
        'Missing owner markers in result',
      );
      delivered.add(event.jobId);
    }
  }

  requireIsolation(delivered.size === byJob.size - people.length, 'Missing result handoffs');
  requireIsolation(
    people.every(({ jobIds }) => failures.has(jobIds.at(-1))),
    'Missing injected model error',
  );
}

function checkOutcomes(
  people: readonly Person[],
  faults: ReadonlyMap<string, Fault>,
  outcomes: ReadonlyMap<
    string,
    Pick<typeof assistantSchema.assistantJobs.$inferSelect, 'state' | 'attempt' | 'failureCode'>
  >,
) {
  for (const { jobIds } of people) {
    for (const id of jobIds) {
      const outcome = outcomes.get(id);
      const failure = faults.get(id) === 'error';
      const attempt = faults.get(id) === 'hold' || faults.get(id) === 'retry' ? 2 : 1;

      requireIsolation(outcome?.state === (failure ? 'failed' : 'ready'), 'Unexpected final job state');
      requireIsolation(outcome.failureCode === (failure ? 'handler_failed' : null), 'Unexpected durable failure code');
      requireIsolation(outcome.attempt === attempt, 'Unexpected number of attempts');
    }
  }
}

it.for(sizes.filter((scenario) => scenario.size === size))(
  'keeps assistant data private across worker processes ($size)',
  { timeout: size === 'large' ? 300_000 : 155_000 },
  async ({ people, jobsPerPerson }, { onTestFinished }) => {
    const workers: Worker[] = [];
    let fixture: Awaited<ReturnType<typeof testPostgres>> | undefined;
    let database: DatabaseResource | undefined;
    let redis: Redis | undefined;
    let monitor: Redis | undefined;
    let phase = 'starting isolated services';

    onTestFinished(async () => {
      for (const worker of workers) {
        worker.child.kill('SIGKILL');

        await worker.closed;
      }

      monitor?.disconnect();
      redis?.disconnect();

      try {
        await database?.close();
      } finally {
        await fixture?.stop();
      }
    });

    try {
      const isolated = await testPostgres();

      fixture = isolated;
      database = createDatabase(fixture.url);
      const s3 = await testBackupS3(fixture.compose);
      const objects = createPrivateObjects({ NODE_ENV: 'test', ...s3.environment })!;

      await runTestCompose(fixture.compose, ['up', '-d', '--wait', 'redis']);

      const { stdout } = await runTestCompose(fixture.compose, ['port', 'redis', '6379']);
      const port = /^(?:127\.0\.0\.1:)?(\d+)$/.exec(stdout.trim())?.[1];

      requireIsolation(port && Number(port) > 0 && Number(port) <= 65535, 'Redis loopback port unavailable');
      const redisUrl = `redis://127.0.0.1:${port}`;

      redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0 });
      redis.on('error', () => undefined);

      await redis.connect();

      phase = 'preparing documents and testing their ownership';
      const records = await seed(database, objects, people, jobsPerPerson);
      const audit = markerAudit(records.map(({ source }) => source));
      const [owner, other] = records;
      const crash = owner.jobIds[0];
      const lost = other.jobIds[0];
      const faults = new Map<string, Fault>([
        [crash, 'hold'],
        [lost, 'hold'],
      ]);

      for (const { jobIds } of records) {
        faults.set(jobIds[1], 'retry');
        faults.set(jobIds.at(-1)!, 'error');
      }

      await checkDocumentBoundary(database, objects, owner, other, audit);

      // Capture short-lived BullMQ writes as well as the final contents of Redis.
      const fence = randomUUID();
      let sawFence = false;
      let redisLeak = false;

      const recording = await redis.monitor();

      monitor = recording;
      monitor.on('error', () => undefined);
      monitor.on('monitor', (_time: string, args: string[]) => {
        sawFence ||= args[0] === 'echo' && args[1] === fence;
        redisLeak ||= args.some((arg) => audit.containsLeak(arg));
      });

      const environment = {
        ...s3.environment,
        DATABASE_URL: fixture.url,
        QUEUE_REDIS_URL: redisUrl,
        ISOLATION_FAULTS: JSON.stringify([...faults]),
      };
      const launch = async (concurrency: string) => {
        const directory = join(fixture!.directory, `worker-${workers.length + 1}`);

        await mkdir(directory);

        const worker = startWorker(directory, { ...environment, ASSISTANT_JOB_CONCURRENCY: concurrency });

        workers.push(worker);

        return worker;
      };
      const makeDue = (id: string) =>
        database!.pool.query('UPDATE assistant_jobs SET next_run_at = statement_timestamp() WHERE id = $1', [id]);
      const held = (worker: Worker, id: string) =>
        vi.waitFor(
          () =>
            requireIsolation(
              worker.messages.some(({ kind, jobId }) => kind === 'held' && jobId === id),
              'Worker did not hold the expected job',
            ),
          { timeout: 15_000 },
        );

      phase = 'holding two jobs in separate workers';

      await makeDue(crash);

      const first = await launch('1');

      await held(first, crash);

      await makeDue(lost);

      const second = await launch('2');

      await held(second, lost);

      requireIsolation(first.child.pid !== second.child.pid, 'Jobs did not reach distinct worker processes');
      const { rowCount: bothRunning } = await database.pool.query(
        "SELECT id FROM assistant_jobs WHERE id IN ($1, $2) AND state = 'running'",
        [crash, lost],
      );

      requireIsolation(bothRunning === 2, 'Jobs did not run concurrently');

      const killedAt = Date.now();

      await stopWorker(first, 'SIGKILL');

      phase = 'expiring leases and completing retries';

      // The surviving worker loses its database lease while the crashed worker's leases expire naturally.
      await database.pool.query(
        `UPDATE assistant_jobs SET run_started_at = statement_timestamp() - interval '2 seconds',
         lease_expires_at = statement_timestamp() - interval '1 second' WHERE id = $1`,
        [lost],
      );

      second.child.send(lost);

      await database.pool.query(
        "UPDATE assistant_jobs SET next_run_at = statement_timestamp() WHERE attempt = 0 AND state = 'queued'",
      );

      const outcomes = await waitForRecovery(database, redis, { killedAt, ownerJobs: owner.jobIds, size });

      await stopWorker(second, 'SIGTERM');

      phase = 'auditing outputs for markers';

      await redis.echo(fence);

      await vi.waitFor(() => requireIsolation(sawFence, 'Redis command capture did not reach its fence'));

      requireIsolation(!redisLeak, 'Private marker found in Redis commands');
      monitor.disconnect();

      await inspectRedis(redis, audit);

      await inspectPostgres(database, audit);

      for (const worker of workers) {
        await inspectWorker(worker, audit);
      }

      const spans = await readFile(join(second.telemetryDir, 'spans.jsonl'), 'utf8');
      const metrics = await readFile(join(second.telemetryDir, 'metrics.jsonl'), 'utf8');

      requireIsolation(
        spans.includes('job.execute') && metrics.includes('job.executions'),
        'Missing worker job telemetry',
      );
      checkResults(records, workers, audit);

      checkOutcomes(records, faults, outcomes);

      phase = 'checking planted leaks';

      await proveDetector(database, redis, second, records, audit);

      const workerRss = workers.flatMap(({ messages }) =>
        messages.flatMap((message) => (message.kind === 'held' ? [message.rssMiB] : [])),
      );

      process.stdout.write(
        `Held worker RSS (MiB) ${workerRss.join(', ')}. Test process peak RSS (MiB) ${Math.round(process.resourceUsage().maxRSS / 1024)}.\n`,
      );
    } catch (error) {
      if (error instanceof IsolationFailure) {
        throw error;
      }

      throw new IsolationFailure(`Assistant isolation failed while ${phase}`);
    }
  },
);
