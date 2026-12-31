import type { Duplex } from 'node:stream';
import { TextDecoder } from 'node:util';

import { maxChangeRounds } from '@visomi-stack/backend-db/assistant-job-policy';
import { z } from 'zod';

export const maxFrameBytes = 1024;
export const assistantIpcFd = 3;

const count = z.int().min(0).max(2_147_483_647);
const step = count.min(1);
const sequence = z.int().positive();
const codeId = z.uuidv4().refine((value) => value === value.toLowerCase());
const authorization = z.union([z.enum(['authorized', 'already_authorized']), z.literal(false)]);
const outcome = z.union([
  z.strictObject({ state: z.enum(['ready', 'waiting_app', 'change_off_topic', 'permanent_failure']) }),
  z.strictObject({ state: z.literal('temporary_failure'), code: z.enum(['temporary_network', 'temporary_provider']) }),
]);

export const childMessage = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('recordStep'), seq: sequence, step }),
  z.strictObject({
    kind: z.literal('authorizeModelCall'),
    seq: sequence,
    callId: codeId,
    maximum: z.strictObject({ totalInputTokens: count, outputTokens: count }),
  }),
  z.strictObject({
    kind: z.literal('settleModelCall'),
    seq: sequence,
    callId: codeId,
    usage: z.strictObject({ inputTokens: count, cacheReadTokens: count, cacheWriteTokens: count, outputTokens: count }),
  }),
  z.strictObject({ kind: z.literal('outcome'), outcome }),
]);

export const startMessage = z.strictObject({
  kind: z.literal('start'),
  id: codeId,
  resultId: codeId,
  change: z.strictObject({ round: step.max(maxChangeRounds), requestId: codeId, previousResultId: codeId }).optional(),
  nextStep: step,
});

export const parentMessage = z.discriminatedUnion('kind', [
  startMessage,
  z.strictObject({ kind: z.literal('reply'), seq: sequence, accepted: z.union([authorization, z.literal(true)]) }),
]);

export type ChildMessage = z.infer<typeof childMessage>;
export type ParentMessage = z.infer<typeof parentMessage>;
export type JobRequest = Exclude<ChildMessage, { kind: 'outcome' }>;
export type Reply = Extract<ParentMessage, { kind: 'reply' }>['accepted'];

export function frame(message: ChildMessage | ParentMessage) {
  const json = JSON.stringify(message);

  if (Buffer.byteLength(json) > maxFrameBytes) {
    throw new Error('assistant_ipc_frame_too_large');
  }

  return `${json}\n`;
}

// Bound the incomplete frame and reject it before decoding or parsing.
export function readFrames(stream: Duplex, receive: (message: unknown) => void, end: () => void, fail: () => void) {
  const pending = Buffer.alloc(maxFrameBytes);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let length = 0;
  let invalid = false;

  function reject() {
    invalid = true;
    fail();
  }

  stream.on('error', reject);
  stream.on('end', () => {
    if (!invalid && length === 0) {
      end();
    } else {
      reject();
    }
  });
  stream.on('data', (chunk: Buffer) => {
    try {
      let from = 0;

      while (!invalid && from < chunk.length) {
        const newline = chunk.indexOf(10, from);
        const to = newline < 0 ? chunk.length : newline;
        const bytes = to - from;

        if (length + bytes > maxFrameBytes) {
          reject();

          return;
        }

        chunk.copy(pending, length, from, to);
        length += bytes;
        from = to + 1;

        if (newline < 0) {
          continue;
        }

        const json = decoder.decode(pending.subarray(0, length));
        const message: unknown = JSON.parse(json);

        if (JSON.stringify(message) !== json) {
          reject();

          return;
        }

        length = 0;
        receive(message);
      }
    } catch {
      reject();
    }
  });
}
