import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { JobHandler } from '@nive/backend-assistant';
import { afterEach, expect, it, vi } from 'vitest';

import { childMessage, parentMessage } from './assistant-ipc';
import { assistantChildLaunch, runChildHandler } from './assistant-process';

afterEach(() => vi.unstubAllEnvs());

function launch(mode: string) {
  const fixture = new URL('../tests/support/assistant-ipc-fixture.ts', import.meta.url);
  const { executable, args, options } = assistantChildLaunch(fixture);
  const child = spawn(executable, [...args, mode], options);
  const controller = new AbortController();
  const job = {
    id: randomUUID(),
    nextStep: 1,
    signal: controller.signal,
    recordStep: vi.fn<Parameters<JobHandler>[0]['recordStep']>().mockResolvedValue(true),
    authorizeModelCall: vi.fn<Parameters<JobHandler>[0]['authorizeModelCall']>(),
    settleModelCall: vi.fn<Parameters<JobHandler>[0]['settleModelCall']>(),
  };

  return { child, job, result: runChildHandler(job, child), controller };
}

function expectGone(pid: number | undefined) {
  expect(pid).toBeDefined();
  expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
}

it('validates every IPC shape and rejects lease metadata, unsafe numbers and extra diagnostics', () => {
  const callId = randomUUID();
  const maximum = { totalInputTokens: 10, outputTokens: 20 };
  const usage = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const authorize = { kind: 'authorizeModelCall', seq: 1, callId, maximum };
  const settle = { kind: 'settleModelCall', seq: 2, callId, usage };
  const start = { kind: 'start', id: randomUUID(), nextStep: 1 };

  for (const message of [authorize, settle, { kind: 'outcome', outcome: { state: 'permanent_failure' } }]) {
    expect(childMessage.safeParse(message).success).toBe(true);
  }

  for (const message of [
    start,
    { ...authorize, lease: 'foreign' },
    { ...authorize, callId: 'invalid' },
    { ...authorize, maximum: { ...maximum, outputTokens: 1.5 } },
    { ...settle, usage: { ...usage, inputTokens: -1 } },
    { ...settle, usage: { ...usage, extra: 0 } },
    { kind: 'outcome', outcome: { state: 'temporary_failure', code: 'raw exception' } },
    { kind: 'recordStep', seq: 0, step: 1 },
    { kind: 'recordStep', seq: 1, step: 2_147_483_648 },
  ]) {
    expect(childMessage.safeParse(message).success).toBe(false);
  }

  expect(parentMessage.safeParse(start).success).toBe(true);
  expect(parentMessage.safeParse({ ...start, account: randomUUID() }).success).toBe(false);
  expect(parentMessage.safeParse({ kind: 'reply', seq: 1, accepted: 'raw error' }).success).toBe(false);
});

it('starts with the explicitly empty environment and fixed flags and reaps after the outcome', async () => {
  for (const key of [
    'DATABASE_URL',
    'QUEUE_REDIS_URL',
    'WEB_PUSH_PRIVATE_KEY',
    'S3_SECRET_ACCESS_KEY',
    'NODE_OPTIONS',
  ]) {
    vi.stubEnv(key, 'synthetic-value');
  }

  const { child, result } = launch('environment');

  await expect(result).resolves.toEqual({ state: 'ready' });

  expectGone(child.pid);
});

it('kills the child on abort and drops an in-flight reply', async () => {
  const { child, job, controller, result } = launch('abort');
  let reply!: (accepted: boolean) => void;
  const write = new Promise<boolean>((resolve) => {
    reply = resolve;
  });

  job.recordStep.mockReturnValue(write);

  try {
    await expect.poll(() => job.recordStep.mock.calls).toEqual([[1]]);

    controller.abort();

    await expect(result).resolves.toEqual({ state: 'permanent_failure' });

    expectGone(child.pid);
  } finally {
    reply(true);
    controller.abort();
  }
});

it.each(['crash', 'oom', 'bad', 'large', 'late', 'duplicate', 'duplicate-key', 'replay'])(
  'reaps the child and returns the controlled failure on %s',
  async (mode) => {
    const { child, job, result } = launch(mode);

    await expect(result).resolves.toEqual({ state: 'permanent_failure' });

    expectGone(child.pid);
    expect(job.recordStep).toHaveBeenCalledTimes(mode === 'replay' ? 1 : 0);
  },
);
