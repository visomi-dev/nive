import type { Database } from '@visomi-stack/backend-db';
import { expect, it, vi } from 'vitest';

import { current, session, storage, user } from '../../tests/support/auth-state';

import { PaymentReminders } from './payment-reminders';

it('postpones a claimed monthly reminder in its own time zone without moving the recurring day', async () => {
  const row = {
    userId: user.id,
    reference: '22222222-2222-4222-8222-222222222222',
    localDate: '2028-03-31',
    localTime: '09:00:00',
    timeZone: 'Pacific/Auckland',
    repeat: 'monthly',
    originalDay: 31,
    nextSendAt: new Date('2028-03-30T20:00:00Z'),
    claimedAt: new Date('2028-02-28T20:00:00Z'),
  };
  const { db } = storage([[user], [session], [row]]);
  const set = vi.fn((values: Partial<typeof row>) => ({
    where: () => ({ returning: async () => [{ ...row, ...values }] }),
  }));

  vi.spyOn(db, 'update').mockReturnValue({ set } as unknown as ReturnType<Database['update']>);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2028-02-28T20:00:00Z'));

  try {
    const reminders = new PaymentReminders(db);
    const result = await reminders.withOwner(session.sid, current, (tx) =>
      reminders.action(tx, current.id, row.reference, 'tomorrow'),
    );

    expect(set).toHaveBeenCalledExactlyOnceWith({
      localDate: '2028-03-31',
      nextSendAt: new Date('2028-02-29T20:00:00Z'),
      claimedAt: null,
    });
    expect(result.reminder).toMatchObject({
      reference: row.reference,
      repeat: 'monthly',
      localDate: '2028-03-31',
      localTime: '09:00',
      originalDay: 31,
      nextSendAt: '2028-02-29T20:00:00.000Z',
      awaitingReview: false,
    });
  } finally {
    vi.useRealTimers();
  }
});
