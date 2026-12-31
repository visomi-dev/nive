import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';

import type { JobHandler, JobOutcome } from '@nive/backend-assistant';

import { assistantIpcFd, childMessage, frame, readFrames, startMessage, type JobRequest } from './assistant-ipc';

const failed: JobOutcome = { state: 'permanent_failure' };
const bootstrap = `
  set -e
  ulimit -c 0
  for path in /proc/self/fd/*; do
    fd=\${path##*/}
    if (( fd > ${assistantIpcFd} )); then
      exec {fd}>&-
    fi
  done
  exec -c "$@"
`;

export function assistantChildLaunch(entry: URL) {
  return {
    executable: '/bin/bash',
    // Close inherited descriptors, preserve the PID across exec and arm the kernel's parent-death signal.
    args: [
      '-c',
      bootstrap,
      'assistant-child',
      '/usr/bin/setpriv',
      '--pdeathsig',
      'KILL',
      process.execPath,
      '--disable-sigusr1',
      '--permission',
      `--allow-fs-read=${fileURLToPath(new URL('.', entry))}`,
      '--max-old-space-size=32',
      '--max-semi-space-size=4',
      fileURLToPath(entry),
      String(process.pid),
    ] as const,
    // The scripted agent uses no environment variables. Descriptor 3 is its only IPC channel.
    options: { env: {}, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] } satisfies SpawnOptions,
  };
}

export const assistantProcessJob: JobHandler = (job) => {
  job.signal.throwIfAborted();
  const { executable, args, options } = assistantChildLaunch(new URL('./assistant-child.js', import.meta.url));

  return runChildHandler(job, spawn(executable, args, options));
};

export async function runChildHandler(job: Parameters<JobHandler>[0], child: ChildProcess): Promise<JobOutcome> {
  const stream = child.stdio[assistantIpcFd];
  let final: JobOutcome | undefined;
  let completed = false;
  let stopping = false;
  let pending = false;
  let seq = 1;
  let nextStep = job.nextStep;
  const calls = new Set<string>();
  let authorizedCall: string | undefined;

  function stop() {
    if (stopping) {
      return;
    }

    stopping = true;
    child.kill('SIGKILL');
  }

  function fail() {
    completed = false;
    stop();
  }

  const closed = new Promise<void>((resolve) => {
    child.on('error', fail);
    child.once('close', (code, signal) => {
      stopping = true;

      if (code !== null || signal !== 'SIGKILL') {
        completed = false;
      }

      resolve();
    });
  });

  function dispatch(request: JobRequest) {
    switch (request.kind) {
      case 'recordStep':
        if (request.step === nextStep && nextStep < 2_147_483_647) {
          nextStep++;

          return job.recordStep(request.step);
        }

        break;
      case 'authorizeModelCall':
        if (!authorizedCall && !calls.has(request.callId)) {
          calls.add(request.callId);

          return job.authorizeModelCall(request.callId, request.maximum).then((accepted) => {
            if (accepted === 'authorized') {
              authorizedCall = request.callId;
            }

            return accepted;
          });
        }

        break;
      case 'settleModelCall':
        if (request.callId === authorizedCall) {
          authorizedCall = undefined;

          return job.settleModelCall(request.callId, request.usage);
        }

        break;
    }

    throw new Error('assistant_ipc_order');
  }

  job.signal.addEventListener('abort', fail, { once: true });

  try {
    if (job.signal.aborted || !(stream instanceof Duplex)) {
      fail();
    } else {
      readFrames(
        stream,
        (raw) => {
          if (stopping) {
            return;
          }

          const parsed = childMessage.safeParse(raw);

          if (!parsed.success || pending || final) {
            fail();

            return;
          }

          const message = parsed.data;

          if (message.kind === 'outcome') {
            final = message.outcome;

            return;
          }

          if (message.seq !== seq++) {
            fail();

            return;
          }

          pending = true;

          void dispatch(message)
            .then((accepted) => {
              if (stopping) {
                return;
              }

              pending = false;
              stream.write(frame({ kind: 'reply', seq: message.seq, accepted }));
            })
            .catch(fail);
        },
        () => {
          completed = !stopping && final !== undefined;
          stop();
        },
        fail,
      );
      const { id, resultId, change } = job;

      stream.write(frame(startMessage.parse({ kind: 'start', id, resultId, change, nextStep: job.nextStep })));
    }
  } catch {
    fail();
  } finally {
    await closed;

    job.signal.removeEventListener('abort', fail);
  }

  return completed && final ? final : failed;
}
