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
    reserveUsage: vi.fn<AssistantJobStore['reserveUsage']>().mockResolvedValue(true),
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

it('passes the checkpoint and binds writes to the claim', async () => {
  const { lease, store } = fixture();

  await runAssistantJob(
    store,
    async ({ id, nextStep, recordStep, reserveUsage }) => {
      expect(id).toBe(lease.id);
      expect(nextStep).toBe(2);

      await expect(reserveUsage(1, 200)).resolves.toBe(true);

      await expect(recordStep(nextStep)).resolves.toBe(true);

      return { state: 'waiting_app' };
    },
    lease.id,
  );

  expect(store.reserveUsage).toHaveBeenCalledWith(lease, 1, 200);
  expect(store.recordStep).toHaveBeenCalledWith(lease, 2);
  expect(store.finish).toHaveBeenCalledWith(lease, 'waiting_app');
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
