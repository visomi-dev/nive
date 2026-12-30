import { registerHooks } from 'node:module';
import { buffer } from 'node:stream/consumers';

import { documentsForJob } from '@nive/backend-assistant';
import { createAssistantJobHandler, createScriptedModel } from '@nive/backend-assistant/agent';
import { assistantSchema, createDatabase } from '@visomi-stack/backend-db';
import { createPrivateObjects } from '@visomi-stack/backend-shared';
import { createTelemetryOptions } from '@visomi-stack/dev-testing/telemetry';
import { initializeObservability } from '@visomi-stack/web-backend-shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { usage } from './assistant-budget';

export type Fault = 'hold' | 'retry' | 'error';
export type FixtureDocument = { document: string; result: string; error: string };

export type WorkerMessage =
  | { kind: 'held'; jobId: string; rssMiB: number }
  | { kind: 'error-injected'; jobId: string }
  | { kind: 'result'; jobId: string; proposal: unknown };

const database = createDatabase(process.env.DATABASE_URL ?? '');
const objects = createPrivateObjects(process.env)!;
const faults = new Map<string, Fault>(JSON.parse(process.env.ISOLATION_FAULTS ?? '[]'));
const workerEntry = new URL('../../src/main.ts', import.meta.url);
const { assistantJobs } = assistantSchema;

initializeObservability(createTelemetryOptions(process.env.ISOLATION_TELEMETRY_DIR ?? '', 'worker'));

function send(message: WorkerMessage) {
  process.send!(message);
}

async function hold(jobId: string, signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    function release(message: unknown) {
      if (message !== jobId) {
        return;
      }

      signal.removeEventListener('abort', abort);
      process.off('message', release);
      resolve();
    }

    function abort() {
      process.off('message', release);
      reject(signal.reason);
    }

    process.on('message', release);
    signal.addEventListener('abort', abort, { once: true });
    send({ kind: 'held', jobId, rssMiB: Math.round(process.memoryUsage.rss() / 1024 ** 2) });
  });
}

export const fakeAgentJob = createAssistantJobHandler({
  openDocument: async (jobId, signal) => {
    const handles = [];

    for await (const handle of documentsForJob(database.db, objects, jobId)) {
      handles.push(handle);
    }

    if (handles.length !== 1) {
      throw new Error('isolation_fixture_document_count');
    }

    const bytes = await buffer(handles[0].open(signal));
    const [job] = await database.db
      .select({ attempt: assistantJobs.attempt })
      .from(assistantJobs)
      .where(eq(assistantJobs.id, jobId));
    const content = { source: JSON.parse(bytes.toString()) as FixtureDocument, jobId, attempt: job.attempt };

    return { mediaType: 'application/json', bytes: Buffer.from(JSON.stringify(content)) };
  },
  toolsFor: (document) => [
    {
      name: 'read_fixture',
      description: 'Read the invented document for this job.',
      input: z.strictObject({}),
      run: async () => JSON.parse(Buffer.from(document.bytes).toString()),
    },
  ],
  createModel: () =>
    createScriptedModel([
      ({ conversation }) => {
        if (conversation.messages.length !== 0) {
          throw new Error('isolation_fixture_initial_conversation');
        }

        return { stopReason: 'tool_calls', calls: [{ name: 'read_fixture', input: {} }], usage: usage(1) };
      },
      async ({ conversation, signal }) => {
        const [message] = conversation.messages;

        if (conversation.messages.length !== 1 || message?.kind !== 'tool_result') {
          throw new Error('isolation_fixture_tool_conversation');
        }

        const { result }: { result: { source: FixtureDocument; jobId: string; attempt: number } } = JSON.parse(
          JSON.parse(message.envelope).data,
        );
        const { source, jobId, attempt } = result;
        const fault = faults.get(jobId);

        if (fault === 'hold' && attempt === 1) {
          await hold(jobId, signal);
        }

        if (fault === 'retry' && attempt === 1) {
          return { stopReason: 'temporary_provider', usage: usage(1) };
        }

        if (fault === 'error') {
          send({ kind: 'error-injected', jobId });

          throw new Error(source.error);
        }

        return {
          stopReason: 'complete',
          result: {
            version: 1,
            entries: [],
            questions: [source.document],
            warnings: [source.result],
            documents: [{ status: 'read' }],
          },
          usage: usage(1),
        };
      },
    ]),
  sink: async (jobId, proposal, signal) => {
    signal.throwIfAborted();
    send({ kind: 'result', jobId, proposal });
  },
});

// Run the worker's actual startup, BullMQ processor, sweep and shutdown with this fake model.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === workerEntry.href && specifier === './fake-agent') {
      return { url: import.meta.url, shortCircuit: true };
    }

    return nextResolve(specifier, context);
  },
});

void import('../../src/main');
