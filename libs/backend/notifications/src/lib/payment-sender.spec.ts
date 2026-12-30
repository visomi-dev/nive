import { setTimeout as delay } from 'node:timers/promises';

import type { Database } from '@visomi-stack/backend-db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { sendDuePaymentReminders, startPaymentReminderSender } from './payment-sender';
import { PushDelivery, type PushOutcome } from './push-delivery';

vi.mock(import('node:timers/promises'), async (original) => {
  const timers = await original();

  return { ...timers, setTimeout: vi.fn() };
});

const config = { subject: 'https://example.test', publicKey: 'synthetic-public', privateKey: 'synthetic-private' };
const reminder = {
  userId: '11111111-1111-4111-8111-111111111111',
  reference: '22222222-2222-4222-8222-222222222222',
  repeat: 'none',
  nextSendAt: new Date(),
};
const sent = { sent: 1, expired: 0, failed: 0 };
const failed = { sent: 0, expired: 0, failed: 1 };
const expired = { sent: 0, expired: 1, failed: 0 };
const noDevices = { sent: 0, expired: 0, failed: 0 };
const partial = { sent: 1, expired: 0, failed: 1 };

function deferred<Value>() {
  let release!: (value: Value) => void;
  const promise = new Promise<Value>((resolve) => {
    release = resolve;
  });

  return { promise, resolve: release };
}

function setup() {
  const selectDue = vi.fn<() => Promise<(typeof reminder)[]>>().mockResolvedValue([]).mockResolvedValueOnce([reminder]);
  const consume = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const update = vi.fn(() => ({ where: consume }));
  const deleteDue = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const query = {
    from: () => query,
    where: () => query,
    orderBy: () => query,
    limit: () => query,
    for: selectDue,
  };
  const tx = {
    execute: vi.fn().mockResolvedValue(undefined),
    select: () => query,
    update: () => ({ set: update }),
    delete: () => ({ where: deleteDue }),
  };
  const transaction = vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx));
  const database = { transaction } as unknown as Database;
  const deliver = vi.spyOn(PushDelivery.prototype, 'deliver').mockResolvedValue(sent);
  const observe = vi.fn<(work: () => Promise<void>) => Promise<void>>((work) => work());
  const reportFailure = vi.fn();

  return { database, selectDue, consume, update, deleteDue, deliver, observe, reportFailure };
}

beforeEach(() => {
  vi.mocked(delay).mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('drains an active delivery and its retry without claiming again or polling after stop', async () => {
  vi.useFakeTimers();
  const { database, selectDue, consume, deliver, observe, reportFailure } = setup();
  const started = deferred<AbortSignal>();
  const pending = deferred<PushOutcome>();

  deliver.mockImplementationOnce((_config, _notice, _user, _target, signal) => {
    started.resolve(signal!);

    return pending.promise;
  });

  const stop = startPaymentReminderSender(database, config, reportFailure, observe);
  const signal = await started.promise;
  const drained = vi.fn();
  const finished = stop().then(drained);

  await Promise.resolve();

  expect(drained).not.toHaveBeenCalled();
  expect(signal.aborted).toBe(false);
  pending.resolve(failed);

  await finished;

  await vi.advanceTimersByTimeAsync(30_000);

  expect(selectDue).toHaveBeenCalledOnce();
  expect(consume).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(deliver.mock.calls[1]).toEqual(deliver.mock.calls[0]);
  expect(delay).toHaveBeenCalledExactlyOnceWith(250, undefined, { signal });
  expect(drained).toHaveBeenCalledOnce();
  expect(reportFailure).not.toHaveBeenCalled();
});

it('delivers an occurrence whose claim is already being written when stop begins', async () => {
  const { database, selectDue, consume, deliver, observe, reportFailure } = setup();
  const writeStarted = deferred<void>();
  const saved = deferred<void>();

  consume.mockImplementationOnce(() => {
    writeStarted.resolve();

    return saved.promise;
  });

  const stop = startPaymentReminderSender(database, config, reportFailure, observe);

  await writeStarted.promise;

  const finished = stop();

  saved.resolve();

  await finished;

  expect(selectDue).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledExactlyOnceWith(
    config,
    { v: 1, kind: 'payment', reference: reminder.reference },
    reminder.userId,
    undefined,
    expect.objectContaining({ aborted: false }),
  );
});

it('leaves the occurrence due when stop begins while the worker selects the row', async () => {
  const { database, selectDue, consume, deliver, observe, reportFailure } = setup();
  const selecting = deferred<void>();
  const selectedRows = deferred<(typeof reminder)[]>();

  selectDue
    .mockReset()
    .mockImplementationOnce(() => {
      selecting.resolve();

      return selectedRows.promise;
    })
    .mockResolvedValue([]);

  const stop = startPaymentReminderSender(database, config, reportFailure, observe);

  await selecting.promise;

  expect(consume).not.toHaveBeenCalled();

  const finished = stop();

  selectedRows.resolve([reminder]);

  await finished;

  expect(selectDue).toHaveBeenCalledOnce();
  expect(consume).not.toHaveBeenCalled();
  expect(deliver).not.toHaveBeenCalled();
});

it('advances stale monthly reminders, recovers a recent occurrence, and deletes stale one-time reminders', async () => {
  vi.useFakeTimers();
  const now = new Date('2028-05-01T08:00:00Z');

  vi.setSystemTime(now);

  const { database, selectDue, update, deleteDue, deliver } = setup();
  const monthly = {
    ...reminder,
    repeat: 'monthly',
    localDate: '2028-01-31',
    localTime: '09:00',
    timeZone: 'UTC',
    nextSendAt: new Date('2028-01-31T09:00:00Z'),
  };
  const recovered = { ...monthly, originalDay: 31, reference: '33333333-3333-4333-8333-333333333333' };
  const stale = { ...monthly, originalDay: 15 };
  const expiredOnce = { ...reminder, nextSendAt: monthly.nextSendAt };
  const { signal } = new AbortController();

  selectDue
    .mockReset()
    .mockResolvedValue([])
    .mockResolvedValueOnce([stale])
    .mockResolvedValueOnce([recovered])
    .mockResolvedValueOnce([expiredOnce]);

  await sendDuePaymentReminders(database, config, new PushDelivery(database), signal);

  expect(update.mock.calls).toEqual([
    [{ localDate: '2028-05-15', nextSendAt: new Date('2028-05-15T09:00:00Z'), claimedAt: null }],
    [{ localDate: '2028-05-31', nextSendAt: new Date('2028-05-31T09:00:00Z'), claimedAt: now }],
  ]);
  expect(deleteDue).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledExactlyOnceWith(
    config,
    { v: 1, kind: 'payment', reference: recovered.reference },
    reminder.userId,
    undefined,
    signal,
  );
});

it('reports a failed check once and resumes on the next poll', async () => {
  vi.useFakeTimers();
  const { database, selectDue, deliver, observe, reportFailure } = setup();

  selectDue.mockReset().mockResolvedValue([]).mockRejectedValueOnce(new Error('synthetic database failure'));

  const stop = startPaymentReminderSender(database, config, reportFailure, observe);

  await vi.advanceTimersByTimeAsync(0);

  expect(reportFailure).toHaveBeenCalledOnce();
  expect(selectDue).toHaveBeenCalledOnce();

  await vi.advanceTimersByTimeAsync(30_000);

  await stop();

  await vi.advanceTimersByTimeAsync(30_000);

  expect(selectDue).toHaveBeenCalledTimes(2);
  expect(reportFailure).toHaveBeenCalledOnce();
  expect(deliver).not.toHaveBeenCalled();
});

it.each([
  {
    label: 'retries twice when two failed attempts precede success',
    outcomes: [failed, failed, sent],
    waits: [250, 500],
    failure: false,
  },
  { label: 'stops after three failed attempts', outcomes: [failed, failed, failed], waits: [250, 500], failure: true },
  { label: 'does not retry after a device accepted the push', outcomes: [partial], waits: [], failure: true },
  { label: 'does not retry expired subscriptions alone', outcomes: [expired], waits: [], failure: false },
  { label: 'does not retry when there are no active subscriptions', outcomes: [noDevices], waits: [], failure: false },
])('$label', async ({ outcomes, waits, failure }) => {
  const { database, consume, deliver, observe } = setup();
  const { signal } = new AbortController();

  for (const outcome of outcomes) {
    deliver.mockResolvedValueOnce(outcome);
  }

  await sendDuePaymentReminders(database, config, new PushDelivery(database), signal, { observeDelivery: observe });

  expect(consume).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledTimes(outcomes.length);
  expect(vi.mocked(delay).mock.calls).toEqual(waits.map((wait) => [wait, undefined, { signal }]));
  expect(observe).toHaveBeenCalledOnce();

  if (failure) {
    await expect(observe.mock.results[0].value).rejects.toThrow('payment_reminder_delivery_failed');
  } else {
    await expect(observe.mock.results[0].value).resolves.toBeUndefined();
  }
});

it('does not start another attempt or claim after the delivery budget expires during a retry wait', async () => {
  const { database, selectDue, consume, deliver, observe } = setup();
  const deadline = new AbortController();

  vi.mocked(delay).mockImplementationOnce(async () => {
    deadline.abort();

    return undefined;
  });
  deliver.mockResolvedValueOnce(failed);

  const push = new PushDelivery(database);

  await sendDuePaymentReminders(database, config, push, deadline.signal, { observeDelivery: observe });

  expect(selectDue).toHaveBeenCalledOnce();
  expect(consume).toHaveBeenCalledOnce();
  expect(deliver).toHaveBeenCalledOnce();

  await expect(observe.mock.results[0].value).rejects.toMatchObject({ name: 'AbortError' });
});
