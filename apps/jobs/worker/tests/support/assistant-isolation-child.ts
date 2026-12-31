import { readFileSync } from 'node:fs';

import { createAssistantJobHandler, createScriptedModel } from '@nive/backend-assistant/agent';
import { z } from 'zod';

import { runAssistantChild } from '../../src/assistant-child-runtime';

import type { ChildFixture, WorkerMessage } from './assistant-isolation-worker';

const setup = new Promise<ChildFixture>((resolve) => process.once('message', resolve));
const usage = { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 };

function send(message: WorkerMessage) {
  process.send!(message);
}

function parentEnvironmentDenied() {
  try {
    readFileSync(`/proc/${process.ppid}/environ`);

    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ERR_ACCESS_DENIED';
  }
}

runAssistantChild(async (job) => {
  const { source, fault, attempt } = await setup;

  send({
    kind: 'started',
    jobId: job.id,
    pid: process.pid,
    cleanEnv: Object.keys(process.env).length === 0,
    parentEnvironmentDenied: parentEnvironmentDenied(),
  });

  return createAssistantJobHandler({
    openDocument: async () => ({ mediaType: 'application/json', bytes: Buffer.from(JSON.stringify(source)) }),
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

          return { stopReason: 'tool_calls', calls: [{ name: 'read_fixture', input: {} }], usage };
        },
        async ({ conversation }) => {
          const [message] = conversation.messages;

          if (conversation.messages.length !== 1 || message?.kind !== 'tool_result') {
            throw new Error('isolation_fixture_tool_conversation');
          }

          const { result }: { result: ChildFixture['source'] } = JSON.parse(JSON.parse(message.envelope).data);

          if ((fault === 'hold' || fault === 'crash') && attempt === 1) {
            await new Promise<void>((resolve) => {
              process.once('message', () => resolve());
              process.send!({ kind: 'held', jobId: job.id, pid: process.pid } satisfies WorkerMessage, () => {
                if (fault === 'crash') {
                  // The parent-death signal must work even with unresponsive JavaScript.
                  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
                }
              });
            });
          }

          if (fault === 'retry' && attempt === 1) {
            return { stopReason: 'temporary_provider', usage };
          }

          if (fault === 'error') {
            // Exercise both stdio sinks with a real marker from the child.
            process.stdout.write(result.error);
            process.stderr.write(result.error);
            send({ kind: 'error-injected', jobId: job.id });

            throw new Error(result.error);
          }

          return {
            stopReason: 'complete',
            result: {
              version: 1,
              entries: [],
              questions: [result.document],
              warnings: [result.result],
              documents: [{ status: 'read' }],
            },
            usage,
          };
        },
      ]),
    sink: async (jobId, proposal, signal) => {
      signal.throwIfAborted();
      send({ kind: 'result', jobId, proposal });
    },
  })(job);
});
