import { expect, it, vi } from 'vitest';

import { current, session, storage, user } from '../../tests/support/auth-state';

import type { PushSender } from './sender';
import { PushNotifications } from './service';

const config = { subject: 'https://example.test', publicKey: 'synthetic-public', privateKey: 'synthetic-private' };
const job = '33333333-3333-4333-8333-333333333333';

it('rejects an invalid endpoint passed directly to the registration service', async () => {
  const { db, run } = storage([[user], [session]]);
  const push = new PushNotifications(db, config);

  await expect(
    push.register(session.sid, current, {
      endpoint: 'https://unapproved.example.test/push',
      keys: { p256dh: 'synthetic-public', auth: 'synthetic-auth' },
      locale: 'en',
    }),
  ).rejects.toMatchObject({ status: 400, code: 'request_invalid' });

  expect(run).toHaveBeenCalledTimes(2);
});

it('skips retired subscriptions and counts rejected endpoints and provider failures', async () => {
  const keys = { p256dh: 'synthetic-public', auth: 'synthetic-auth' };
  const endpoint = 'https://fcm.googleapis.com/push/synthetic';
  const { db, run } = storage([
    [{ id: 'retired' }, { id: 'invalid' }, { id: 'unavailable' }],
    [],
    [{ endpoint: 'https://unapproved.example.test/push', ...keys }],
    [{ endpoint, ...keys }],
  ]);
  const send = vi.fn<PushSender>().mockResolvedValue(0);
  const push = new PushNotifications(db, config, send);

  await expect(push.jobFinished(user.id, job)).resolves.toEqual({ sent: 0, expired: 0, failed: 2 });

  expect(run).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenCalledExactlyOnceWith(config, { endpoint, keys }, { v: 1, kind: 'job-finished', job });
});

it('does not query for recipients when job notices are disabled', async () => {
  const { db, run } = storage();
  const push = new PushNotifications(db);

  await expect(push.jobWaiting(user.id, job)).resolves.toEqual({ sent: 0, expired: 0, failed: 0 });

  expect(run).not.toHaveBeenCalled();
});
