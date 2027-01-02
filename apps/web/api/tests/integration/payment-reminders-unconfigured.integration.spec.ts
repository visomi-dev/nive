import { randomUUID } from 'node:crypto';

import { notificationSchema } from '@visomi-stack/backend-db';
import { describe, expect, it } from 'vitest';

import { authenticationFixture } from './support/auth';
import { reminderBackupObjects, reminderRuntime } from './support/runtime-reminders';

const { paymentReminders } = notificationSchema;
const path = '/notifications/push';
const payments = '/notifications/payment-reminders';
const futureSchedule = {
  localDate: '2099-01-31',
  localTime: '09:00',
  timeZone: 'America/New_York',
  repeat: 'monthly',
} as const;

describe('payment reminders without Web Push keys', () => {
  const fixture = authenticationFixture({ appOptions: { backupObjects: reminderBackupObjects } });

  it('lets an authorized runtime list and remove saved schedules without Web Push keys', async () => {
    const account = await fixture.signup();
    const agent = await reminderRuntime(fixture, account);
    const reference = randomUUID();

    await expect(agent.recognize()).resolves.toMatchObject({ status: 200 });

    await fixture.db.insert(paymentReminders).values({
      ...futureSchedule,
      userId: account.userId,
      reference,
      originalDay: 31,
      nextSendAt: new Date('2099-01-31T14:00:00Z'),
    });

    await expect(agent.call({ action: 'list' })).resolves.toMatchObject({
      status: 200,
      data: { enabled: false, hasNotifications: false, reminders: [{ reference }] },
    });

    for (const command of [
      { action: 'save', reference, schedule: futureSchedule },
      { action: 'paid', reference },
      { action: 'tomorrow', reference },
    ] as const) {
      await expect(agent.call(command)).resolves.toMatchObject({
        status: 503,
        data: { error: 'payment_reminders_unavailable' },
      });
    }

    await expect(agent.call({ action: 'remove', reference })).resolves.toMatchObject({
      status: 200,
      data: { enabled: false },
    });

    await expect(agent.call({ action: 'list' })).resolves.toMatchObject({ data: { reminders: [] } });
  });

  it('hides the opt-in while owners can still list and delete saved schedules', async () => {
    const { browser, userId } = await fixture.signup();
    const reference = randomUUID();
    const target = `${payments}/${reference}`;

    await fixture.db.insert(paymentReminders).values({
      ...futureSchedule,
      userId,
      reference,
      originalDay: 31,
      nextSendAt: new Date('2099-01-31T14:00:00Z'),
    });

    const status = await browser.call('GET', path);

    expect(status.data).toEqual({ publicKey: null, subscription: null });

    await expect(browser.call('PUT', target, futureSchedule)).resolves.toMatchObject({
      status: 503,
      data: { error: 'payment_reminders_unavailable' },
    });

    await expect(browser.call('GET', payments)).resolves.toMatchObject({
      status: 200,
      data: [expect.objectContaining({ reference })],
    });

    await expect(browser.call('DELETE', target)).resolves.toMatchObject({ status: 204 });

    await expect(browser.call('GET', payments)).resolves.toMatchObject({ status: 200, data: [] });
  });
});
