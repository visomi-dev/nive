import { randomUUID } from 'node:crypto';

import { afterEach, expect, it, vi } from 'vitest';

import { leaseMs } from './policy';
import { runAssistantJob, type JobHandler } from './runner';
import type { AssistantJobStore } from './store';

function fixture(remainingMs = 60_000) {
  const lease = { id: randomUUID(), token: randomUUID(), nextStep: 2, remainingMs };
  const store = {
    claim: vi.fn<AssistantJobStore['claim']>().mockResolvedValue(lease),
    recordStep: vi.fn<AssistantJobStore['recordStep']>().mockResolvedValue(true),
    authorizeModelCall: vi.fn<AssistantJobStore['authorizeModelCall']>().mockResolvedValue('authorized'),
    settleModelCall: vi.fn<AssistantJobStore['settleModelCall']>().mockResolvedValue(true),
    renew: vi.fn<AssistantJobStore['renew']>().mockResolvedValue(true),
    finish: vi.fn<AssistantJobStore['finish']>().mockResolvedValue('ready'),
  };

  return { lease, store };
}

afterEach(() => {
  vi.useRealTimers();
});

it('ignores a delivery it cannot claim', async () => {
  const { lease, store } = fixture();
  const handler = vi.fn<JobHandler>();

  store.claim.mockResolvedValue(undefined);

  await expect(runAssistantJob(store, handler, lease.id)).resolves.toBe('ignored');

  expect(handler).not.toHaveBeenCalled();
  expect(store.finish).not.toHaveBeenCalled();
});

it('passes the round and checkpoint and binds writes to the claim', async () => {
  const { lease, store } = fixture();
  const change = { round: 1, requestId: randomUUID(), previousResultId: randomUUID() };
  const claim = { ...lease, change };
  const callId = randomUUID();
  const maximum = { totalInputTokens: 10, outputTokens: 12 };
  const usage = { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 12 };

  store.claim.mockResolvedValue(claim);

  await runAssistantJob(
    store,
    async ({ id, resultId, change: round, nextStep, recordStep, authorizeModelCall, settleModelCall }) => {
      expect(id).toBe(claim.id);
      expect(resultId).toBe(claim.token);
      expect(round).toEqual(change);
      expect(nextStep).toBe(2);

      await expect(authorizeModelCall(callId, maximum)).resolves.toBe('authorized');

      await expect(settleModelCall(callId, usage)).resolves.toBe(true);

      await expect(recordStep(nextStep)).resolves.toBe(true);

      return { state: 'waiting_app' };
    },
    lease.id,
  );

  expect(store.authorizeModelCall).toHaveBeenCalledWith(claim, callId, maximum);
  expect(store.settleModelCall).toHaveBeenCalledWith(claim, callId, usage);
  expect(store.recordStep).toHaveBeenCalledWith(claim, 2);
  expect(store.finish).toHaveBeenCalledWith(claim, 'waiting_app');
});

it('uses only the explicit temporary classification and normalizes thrown errors', async () => {
  const { lease, store } = fixture();

  await runAssistantJob(store, async () => ({ state: 'temporary_failure', code: 'temporary_provider' }), lease.id);

  await runAssistantJob(
    store,
    async () => {
      throw new Error('synthetic private value');
    },
    lease.id,
  );

  expect(store.finish.mock.calls).toEqual([
    [lease, 'temporary_provider'],
    [lease, 'handler_failed'],
  ]);
});

it('renews the lease, stops on a refused renewal, and fences a late handler write', async () => {
  vi.useFakeTimers();
  const { lease, store } = fixture();
  let context: Parameters<JobHandler>[0] | undefined;

  store.renew.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

  const running = runAssistantJob(
    store,
    (job) => {
      context = job;

      return new Promise(() => undefined);
    },
    lease.id,
  );

  await vi.advanceTimersByTimeAsync(leaseMs / 3);

  expect(store.renew).toHaveBeenCalledWith(lease);
  expect(context?.signal.aborted).toBe(false);

  await vi.advanceTimersByTimeAsync(leaseMs / 3);

  await expect(running).resolves.toBe('interrupted');

  expect(context?.signal.aborted).toBe(true);

  await expect(context?.recordStep(2)).resolves.toBe(false);

  expect(store.recordStep).not.toHaveBeenCalled();
  expect(store.finish).not.toHaveBeenCalled();
});

it('finishes at the budget deadline even when the handler never resolves', async () => {
  vi.useFakeTimers();
  const { lease, store } = fixture(200);
  let signal: AbortSignal | undefined;
  const running = runAssistantJob(
    store,
    (job) => {
      signal = job.signal;

      return new Promise(() => undefined);
    },
    lease.id,
  );

  await vi.advanceTimersByTimeAsync(200);

  await running;

  expect(signal?.aborted).toBe(true);
  expect(store.finish).toHaveBeenCalledWith(lease, 'time_limit');
});

it.each(['deadline', 'lease loss', 'shutdown'])(
  'waits for process teardown on %s before releasing the run',
  async (cause) => {
    vi.useFakeTimers();
    const { lease, store } = fixture(cause === 'deadline' ? 200 : 60_000);
    const shutdown = new AbortController();
    let stopped!: () => void;
    const exiting = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const handler = vi.fn<JobHandler>(async () => {
      await exiting;

      return { state: 'permanent_failure' };
    });

    store.renew.mockResolvedValue(false);
    const released = vi.fn();
    const run = runAssistantJob(store, handler, lease.id, {
      shutdown: shutdown.signal,
      waitForHandlerOnAbort: true,
    }).then(released);

    await vi.advanceTimersByTimeAsync(0);

    if (cause === 'shutdown') {
      shutdown.abort();
    } else {
      await vi.advanceTimersByTimeAsync(cause === 'deadline' ? 200 : leaseMs / 3);
    }

    expect(handler.mock.calls[0][0].signal.aborted).toBe(true);
    expect(released).not.toHaveBeenCalled();
    expect(store.finish).not.toHaveBeenCalled();

    stopped();

    await run;

    if (cause === 'deadline') {
      expect(store.finish).toHaveBeenCalledExactlyOnceWith(lease, 'time_limit');
    } else {
      expect(released).toHaveBeenCalledExactlyOnceWith('interrupted');
      expect(store.finish).not.toHaveBeenCalled();
    }
  },
);
