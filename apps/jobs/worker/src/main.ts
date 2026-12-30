import {
  AssistantJobStore,
  cleanDocumentStorage,
  documentStorageEnabled,
  createAssistantConsumer,
  createAssistantQueue,
  runAssistantJob,
} from '@nive/backend-assistant';
import { createDatabase, type DatabaseResource } from '@visomi-stack/backend-db';
import { createPrivateObjects } from '@visomi-stack/backend-shared';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { Redis } from 'ioredis';

import packageJson from '../package.json' with { type: 'json' };

import { workerConfig } from './config';
import { syntheticJob } from './synthetic';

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

async function main() {
  const documentsEnabled = documentStorageEnabled(process.env);

  if (process.env.ASSISTANT_JOBS !== 'on' && !documentsEnabled) {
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
  let sweepTimer: ReturnType<typeof setTimeout> | undefined;
  let sweeping: Promise<void> | undefined;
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
    clearTimeout(sweepTimer);

    try {
      // Drain the consumer before closing Redis or PostgreSQL. A crash leaves the lease for the sweep.
      await within(
        (async () => {
          const drain = await Promise.allSettled([sweeping, consumer?.close()]);
          const close = await Promise.allSettled([queue?.close(), database?.close()]);

          requireSettled([...drain, ...close]);
        })(),
        15_000,
      );
    } catch {
      telemetry.event('runtime.failed', 'shutdown_failed');
      exitCode = 1;
    } finally {
      connections.forEach((connection) => connection.disconnect());
    }

    if (exitCode === 0) {
      telemetry.event('runtime.stopped');
    }

    const flushed = await telemetry.shutdown(1_000);

    process.exit(flushed ? exitCode : 1);
  }

  process.once('SIGTERM', () => void stop(0));
  process.once('SIGINT', () => void stop(0));

  try {
    const config = workerConfig(process.env);

    const objects = documentsEnabled ? createPrivateObjects(process.env) : undefined;

    if (documentsEnabled && !objects) {
      throw new Error('document_storage_configuration_invalid');
    }

    const resource = (database = createDatabase(config?.databaseUrl ?? process.env.DATABASE_URL ?? '', reportFailure));
    const store = new AssistantJobStore(resource.db);

    await startConsumer();

    async function startConsumer() {
      if (!config) {
        return;
      }

      const producerConnection = redis(config.redisUrl, false);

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

      queue = createAssistantQueue(producerConnection, reportFailure);
      consumer = createAssistantConsumer(
        redis(config.redisUrl, true),
        config.concurrency,
        (id) =>
          telemetry.runJob(
            undefined,
            async () => {
              const result = await runAssistantJob(store, syntheticJob, id);

              if (result === 'failed' || result === 'queued' || result === 'interrupted') {
                throw new Error('assistant_job_attempt_failed');
              }
            },
            { logCorrelation: false },
          ),
        reportFailure,
      );

      await within(consumer.waitUntilReady(), 5_000);
    }

    async function sweepJobs() {
      if (!queue) {
        return;
      }

      const due = await store.sweep();

      if (!stopping) {
        await queue.enqueue(due.map(({ id }) => id));
      }
    }

    async function sweepDocuments() {
      if (!objects) {
        return;
      }

      const result = await cleanDocumentStorage(resource.db, objects);

      if (result === 'retry') {
        reportFailure();
      }
    }

    async function sweep() {
      const results = await Promise.allSettled([sweepJobs(), sweepDocuments().catch(reportFailure)]);

      requireSettled(results);
    }

    function scheduleSweep() {
      if (stopping) {
        return;
      }

      sweepTimer = setTimeout(() => {
        sweeping = sweep().catch(reportFailure).finally(scheduleSweep);
      }, 2_000);
    }

    if (stopping) {
      return;
    }

    sweeping = sweep();

    await within(sweeping, 5_000);

    if (!stopping) {
      telemetry.event('runtime.started');
      scheduleSweep();

      await consumer?.run();
    }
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

void main().catch(() => {
  process.exitCode = 1;
});
