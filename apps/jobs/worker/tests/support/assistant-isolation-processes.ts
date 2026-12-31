import { fork } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { rolldown } from 'rolldown';
import { vi } from 'vitest';

import { inventedBudgetEnvironment } from './assistant-budget';
import { requireIsolation } from './assistant-isolation-audit';
import type { WorkerMessage } from './assistant-isolation-worker';

const workerEntry = fileURLToPath(new URL('./assistant-isolation-worker.ts', import.meta.url));
const tsconfig = fileURLToPath(new URL('../../../../../tsconfig.base.json', import.meta.url));

export async function buildIsolationChild(directory: string) {
  const input = fileURLToPath(new URL('./assistant-isolation-child.ts', import.meta.url));
  const bundleDirectory = await realpath(directory);
  const file = join(bundleDirectory, 'assistant-child', 'assistant-isolation-child.mjs');
  const bundle = await rolldown({ input, tsconfig, platform: 'node' });

  try {
    await bundle.write({ file, format: 'es' });
  } finally {
    await bundle.close();
  }

  return file;
}

export function startWorker(telemetryDir: string, environment: NodeJS.ProcessEnv) {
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

export type Worker = ReturnType<typeof startWorker>;

export async function stopWorker(worker: Worker, signal: NodeJS.Signals) {
  worker.child.kill(signal);
  const timeout = setTimeout(() => worker.child.kill('SIGKILL'), 16_000);
  const status = await worker.closed.finally(() => clearTimeout(timeout));

  requireIsolation(signal === 'SIGKILL' ? status.signal === 'SIGKILL' : status.code === 0, 'Unexpected worker exit');
}

export function waitForHeld(worker: Worker, id: string) {
  return vi.waitFor(
    () => {
      const child = worker.messages.find((event) => event.kind === 'held' && event.jobId === id);

      const started = worker.messages.some((event) => event.kind === 'started' && event.jobId === id);

      requireIsolation(
        child?.kind === 'held',
        `Worker did not hold the expected job (started=${started}, workerExit=${worker.child.exitCode})`,
      );

      return child;
    },
    { timeout: 15_000 },
  );
}

export function waitForExit(pid: number) {
  return vi.waitFor(
    () => {
      try {
        process.kill(pid, 0);
      } catch (error) {
        requireIsolation((error as NodeJS.ErrnoException).code === 'ESRCH', 'Unexpected PID lookup error');

        return;
      }

      requireIsolation(false, 'Assistant child still present after the attempt');
    },
    { timeout: 5_000 },
  );
}
