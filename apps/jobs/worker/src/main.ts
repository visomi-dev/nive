import {
  AssistantJobStore,
  assistantJobsEnabled,
  createAssistantConsumer,
  createAssistantQueue,
  runAssistantJob,
  type JobHandler,
} from '@nive/backend-assistant';
import { documentStorageEnabled } from '@nive/backend-assistant/documents';
import { startPaymentReminderSender } from '@nive/backend-notifications';
import { createDatabase, type DatabaseResource } from '@visomi-stack/backend-db';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { Redis } from 'ioredis';

import packageJson from '../package.json' with { type: 'json' };

import { assistantProcessJob } from './assistant-process';
import { workerConfig, type AssistantWorkerConfig } from './config';
import { workerSweep } from './sweep';

const shutdownDeadlineMs = 15_000;
const shutdownCleanupMs = 3_000;

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const result = await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('assistant_worker_deadline')), ms);
      }),
    ]);

    return result;
  } finally {
    clearTimeout(timer);
  }
}

export async function startWorker(assistantHandler: JobHandler = assistantProcessJob) {
  const assistantEnabled = assistantJobsEnabled(process.env);
  const paymentsEnabled = process.env.PAYMENT_REMINDERS === 'on';

  if (!assistantEnabled && !paymentsEnabled && !documentStorageEnabled(process.env)) {
    return;
  }

  const telemetry = initializeObservability({
    service: 'worker',
    version: packageJson.version,
    environment: process.env.NODE_ENV,
  });
  const reportFailure = () => telemetry.event('runtime.failed');
  let database: DatabaseResource | undefined;
  let queue: ReturnType<typeof createAssistantQueue> | undefined;
  let consumer: ReturnType<typeof createAssistantConsumer> | undefined;
  const sweep = workerSweep(reportFailure);
  const shutdown = new AbortController();
  let sweepAssistant: (() => Promise<void>) | undefined;
  let stopReminders: (() => Promise<void>) | undefined;
  let stopping = false;
  const connections: Redis[] = [];

  function redis(url: string, blocking: boolean) {
    const connection = new Redis(url, {
      lazyConnect: true,
      connectTimeout: 3_000,
      maxRetriesPerRequest: blocking ? null : 0,
      ...(blocking ? {} : { enableOfflineQueue: false, commandTimeout: 2_000 }),
    });

    connection.on('error', reportFailure);
    connections.push(connection);

    return connection;
  }

  async function stop(exitCode: number) {
    if (stopping) {
      return;
    }

    stopping = true;
    const forceStop =
      exitCode === 0 ? setTimeout(() => shutdown.abort(), shutdownDeadlineMs - shutdownCleanupMs) : undefined;

    if (exitCode !== 0) {
      shutdown.abort();
    }

    try {
      // Drain the consumer before closing Redis or PostgreSQL. A crash leaves the lease for the sweep.
      await within(
        (async () => {
          const drain = await Promise.allSettled([...sweep.stop(), consumer?.close(), stopReminders?.()]);
          const close = await Promise.allSettled([queue?.close(), database?.close()]);

          requireSettled([...drain, ...close]);
        })(),
        shutdownDeadlineMs,
      );
    } catch {
      telemetry.event('runtime.failed', 'shutdown_failed');
      exitCode = 1;
    } finally {
      clearTimeout(forceStop);
      connections.forEach((connection) => connection.disconnect());
    }

    if (exitCode === 0) {
      telemetry.event('runtime.stopped');
    }

    const flushed = await telemetry.shutdown(1_000);

    process.exit(flushed ? exitCode : 1);
  }

  async function prepareAssistant(
    db: DatabaseResource['db'],
    { redisUrl, concurrency, budget }: AssistantWorkerConfig,
  ) {
    if (stopping) {
      return;
    }

    const store = new AssistantJobStore(db, budget, () => telemetry.event('assistant.monthly_model_cap'));
    const producerConnection = redis(redisUrl, false);

    await within(producerConnection.connect(), 5_000);

    if (stopping) {
      return;
    }

    const policy = await producerConnection.config('GET', 'maxmemory-policy');

    if (stopping) {
      return;
    }

    if (policy[0] !== 'maxmemory-policy' || policy[1] !== 'noeviction') {
      throw new Error('assistant_redis_policy_invalid');
    }

    const producer = (queue = createAssistantQueue(producerConnection, reportFailure));
    const worker = (consumer = createAssistantConsumer(
      redis(redisUrl, true),
      concurrency,
      (id) =>
        telemetry.runJob(
          undefined,
          async () => {
            if (stopping) {
              return;
            }

            const result = await runAssistantJob(store, assistantHandler, id, {
              shutdown: shutdown.signal,
              waitForHandlerOnAbort: true,
            });

            if (result === 'failed' || result === 'queued' || result === 'interrupted') {
              throw new Error('assistant_job_attempt_failed');
            }
          },
          { logCorrelation: false },
        ),
      reportFailure,
    ));

    await within(worker.waitUntilReady(), 5_000);

    sweepAssistant = async () => {
      const due = await store.sweep();

      if (!stopping) {
        await producer.enqueue(due.map(({ id }) => id));
      }
    };
  }

  process.once('SIGTERM', () => void stop(0));
  process.once('SIGINT', () => void stop(0));

  try {
    const config = workerConfig(process.env);

    if (!config) {
      await telemetry.shutdown();

      return;
    }

    database = createDatabase(config.databaseUrl, reportFailure);

    if (config.payments) {
      await within(database.pool.query('SELECT 1'), 5_000);
    }

    if (stopping) {
      return;
    }

    if (config.assistant) {
      await prepareAssistant(database.db, config.assistant);
    }

    if (stopping) {
      return;
    }

    await within(sweep.start(database.db, config.documents, sweepAssistant), 5_000);

    if (stopping) {
      return;
    }

    if (config.payments) {
      stopReminders = startPaymentReminderSender(database.db, config.payments, reportFailure, (deliver) =>
        telemetry.runJob(undefined, deliver, { logCorrelation: false }),
      );
    }

    telemetry.event('runtime.started');

    await consumer?.run();
  } catch {
    if (!stopping) {
      telemetry.event('runtime.failed', 'startup_failed');

      await stop(1);
    }
  }
}

function requireSettled(results: PromiseSettledResult<unknown>[]) {
  if (results.some(({ status }) => status === 'rejected')) {
    throw new Error('assistant_shutdown_failed');
  }
}

if (import.meta.main) {
  void startWorker().catch(() => {
    process.exitCode = 1;
  });
}
