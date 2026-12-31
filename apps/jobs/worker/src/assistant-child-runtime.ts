import { Socket } from 'node:net';

import type { JobHandler } from '@nive/backend-assistant';

import { assistantIpcFd, frame, parentMessage, readFrames, type JobRequest, type Reply } from './assistant-ipc';

type Request = JobRequest extends infer Message ? (Message extends JobRequest ? Omit<Message, 'seq'> : never) : never;

function fail() {
  process.exit(1);
}

export function runAssistantChild(handler: JobHandler) {
  // Cover the interval before setpriv could arm the kernel signal.
  if (String(process.ppid) !== process.argv[2]) {
    fail();
  }

  const stream = new Socket({ fd: assistantIpcFd, readable: true, writable: true, allowHalfOpen: true });
  const signal = new AbortController().signal;
  let started = false;
  let seq = 0;
  let pending: { kind: Request['kind']; resolve: (accepted: Reply) => void } | undefined;

  function request(message: Request) {
    if (pending) {
      throw new Error('assistant_ipc_order');
    }

    return new Promise<Reply>((resolve) => {
      pending = { kind: message.kind, resolve };
      stream.write(frame({ ...message, seq: ++seq }));
    });
  }

  readFrames(
    stream,
    (raw) => {
      const parsed = parentMessage.safeParse(raw);

      if (!parsed.success) {
        fail();

        return;
      }

      const message = parsed.data;

      if (message.kind === 'start' && !started) {
        started = true;

        void handler({
          id: message.id,
          resultId: message.resultId,
          change: message.change,
          nextStep: message.nextStep,
          signal,
          recordStep: async (step) => {
            const accepted = await request({ kind: 'recordStep', step });

            return accepted === true;
          },
          authorizeModelCall: async (callId, maximum) => {
            const reply = await request({ kind: 'authorizeModelCall', callId, maximum });

            return reply === true ? false : reply;
          },
          settleModelCall: async (callId, usage) => {
            const accepted = await request({ kind: 'settleModelCall', callId, usage });

            return accepted === true;
          },
        })
          .then((outcome) => {
            if (pending) {
              fail();

              return;
            }

            // The runner only consumes the permanent state. Keep agent-specific diagnostics off IPC.
            stream.end(
              frame({
                kind: 'outcome',
                outcome: outcome.state === 'permanent_failure' ? { state: outcome.state } : outcome,
              }),
            );
          })
          .catch(fail);
      } else if (
        message.kind === 'reply' &&
        pending &&
        message.seq === seq &&
        (pending.kind === 'authorizeModelCall' ? message.accepted !== true : typeof message.accepted === 'boolean')
      ) {
        const { resolve } = pending;

        pending = undefined;
        resolve(message.accepted);
      } else {
        fail();
      }
    },
    fail,
    fail,
  );
}
