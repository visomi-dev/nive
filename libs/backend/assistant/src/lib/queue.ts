import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';

import { isJobId } from './policy';

export const assistantQueueName = 'assistant-jobs-v1';
const wake = 'wake';

type WakeData = Record<string, never>;

export function createAssistantQueue(connection: Redis, reportFailure: () => void) {
  const queue = new Queue<WakeData>(assistantQueueName, {
    connection,
    defaultJobOptions: { attempts: 1, removeOnComplete: true, removeOnFail: true, stackTraceLimit: 0 },
  });

  queue.on('error', reportFailure);

  return {
    async enqueue(ids: readonly string[]) {
      if (ids.some((id) => !isJobId(id))) {
        throw new Error('assistant_job_id_invalid');
      }

      if (ids.length > 0) {
        // The custom BullMQ job ID is the whole wake-up signal and deduplicates pending entries.
        await queue.addBulk(ids.map((id) => ({ name: wake, data: {}, opts: { jobId: id } })));
      }
    },
    close: () => queue.close(),
  };
}

export function createAssistantConsumer(
  connection: Redis,
  concurrency: number,
  processJob: (id: string) => Promise<void>,
  reportFailure: () => void,
) {
  const worker = new Worker<WakeData, void>(
    assistantQueueName,
    async (job) => {
      if (job.name === wake && job.id && isJobId(job.id)) {
        try {
          await processJob(job.id);
        } catch {
          // Acknowledge the wake-up without storing a processing error in Redis.
          // PostgreSQL and the sweep own recovery after an interrupted attempt.
        }
      }
    },
    { connection, concurrency, autorun: false, maxStalledCount: 0 },
  );

  worker.on('error', reportFailure);

  return worker;
}
