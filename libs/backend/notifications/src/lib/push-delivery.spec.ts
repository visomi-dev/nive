import type { Database } from '@visomi-stack/backend-db';
import { expect, it, vi } from 'vitest';

import { PushDelivery } from './push-delivery';
import type { PushSender } from './sender';

it('skips retired subscriptions and counts rejected endpoints and provider failures', async () => {
  const config = { subject: 'https://example.test', publicKey: 'synthetic-public', privateKey: 'synthetic-private' };
  const keys = { p256dh: 'synthetic-public', auth: 'synthetic-auth' };
  const endpoint = 'https://fcm.googleapis.com/push/synthetic';
  const userId = '11111111-1111-4111-8111-111111111111';
  const job = '33333333-3333-4333-8333-333333333333';
  const run = vi
    .fn<() => Promise<unknown[]>>()
    .mockResolvedValueOnce([{ id: 'retired' }, { id: 'invalid' }, { id: 'unavailable' }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ endpoint: 'https://unapproved.example.test/push', ...keys }])
    .mockResolvedValueOnce([{ endpoint, ...keys }]);
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    for: run,
    then: (resolve: (value: unknown[]) => void, reject: (error: unknown) => void) => run().then(resolve, reject),
  };
  const client = {
    select: () => query,
    transaction: (work: (tx: Pick<Database, 'select'>) => Promise<unknown>) =>
      work(client as unknown as Pick<Database, 'select'>),
  };
  const send = vi.fn<PushSender>().mockResolvedValue(0);
  const push = new PushDelivery(client as unknown as Database, send);

  await expect(push.deliver(config, { v: 1, kind: 'job-finished', job }, userId)).resolves.toEqual({
    sent: 0,
    expired: 0,
    failed: 2,
  });

  expect(run).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenCalledExactlyOnceWith(config, { endpoint, keys }, { v: 1, kind: 'job-finished', job });
});

it('does not start a provider POST when the budget expires while locking the recipient', async () => {
  const config = { subject: 'https://example.test', publicKey: 'synthetic-public', privateKey: 'synthetic-private' };
  const userId = '11111111-1111-4111-8111-111111111111';
  const notice = { v: 1, kind: 'payment', reference: '22222222-2222-4222-8222-222222222222' } as const;
  const deadline = new AbortController();
  const locked = vi.fn(async () => {
    deadline.abort();

    return [{ endpoint: 'https://fcm.googleapis.com/push/synthetic', p256dh: 'synthetic-key', auth: 'synthetic-auth' }];
  });
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    for: locked,
    then: (resolve: (rows: { id: string }[]) => void) => resolve([{ id: 'synthetic-subscription' }]),
  };
  const tx = { select: () => query, execute: vi.fn().mockResolvedValue(undefined) };
  const client = { transaction: (work: (tx: unknown) => Promise<unknown>) => work(tx) };
  const send = vi.fn<PushSender>();
  const push = new PushDelivery(client as unknown as Database, send);

  await expect(push.deliver(config, notice, userId, undefined, deadline.signal)).resolves.toEqual({
    sent: 0,
    expired: 0,
    failed: 1,
  });

  expect(tx.execute).toHaveBeenCalledTimes(2);
  expect(locked).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});
