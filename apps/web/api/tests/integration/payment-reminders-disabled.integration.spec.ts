import { randomUUID } from 'node:crypto';

import type { PushSender } from '@nive/backend-notifications';
import { notificationSchema } from '@visomi-stack/backend-db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';

import { authenticationFixture } from './support/auth';
import { pushRegistration as registration } from './support/push';
import { reminderBackupObjects, reminderRuntime } from './support/runtime-reminders';

const { paymentReminders } = notificationSchema;
const webPush = { ...generateVAPIDKeys(), subject: 'https://example.test' };
const path = '/notifications/push';
const payments = '/notifications/payment-reminders';
const futureSchedule = {
  localDate: '2099-01-31',
  localTime: '09:00',
  timeZone: 'America/New_York',
  repeat: 'monthly',
} as const;

describe('disabled payment reminder delivery', () => {
  const sender = vi.fn<PushSender>();
  const disabledFixture = authenticationFixture({
    appOptions: { webPush, pushSender: sender, backupObjects: reminderBackupObjects },
  });

  beforeEach(() => {
    sender.mockReset().mockResolvedValue(201);
  });

  it('lets an authorized runtime list and remove saved schedules with reminders off', async () => {
    const account = await disabledFixture.signup();
    const agent = await reminderRuntime(disabledFixture, account);
    const reference = randomUUID();

    await expect(agent.recognize()).resolves.toMatchObject({ status: 200 });

    await disabledFixture.db.insert(paymentReminders).values({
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
    const { browser, userId } = await disabledFixture.signup();
    const reference = randomUUID();
    const target = `${payments}/${reference}`;

    await disabledFixture.db.insert(paymentReminders).values({
      ...futureSchedule,
      userId,
      reference,
      originalDay: 31,
      nextSendAt: new Date('2099-01-31T14:00:00Z'),
    });

    const status = await browser.call('GET', path);

    expect(status.data).toEqual({ publicKey: webPush.publicKey, subscription: null });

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

  it('reports missing and expired test subscriptions and removes an active subscription on request', async () => {
    const { browser } = await disabledFixture.signup();

    await expect(browser.call('POST', `${path}/test`, {})).resolves.toMatchObject({
      status: 404,
      data: { error: 'push_subscription_missing' },
    });

    expect(sender).not.toHaveBeenCalled();

    await expect(browser.call('PUT', path, registration())).resolves.toMatchObject({ status: 204 });

    sender.mockResolvedValueOnce(410);

    await expect(browser.call('POST', `${path}/test`, {})).resolves.toMatchObject({
      status: 410,
      data: { error: 'push_expired' },
    });

    await expect(browser.call('GET', path)).resolves.toMatchObject({ data: { subscription: null } });

    await expect(browser.call('PUT', path, registration())).resolves.toMatchObject({ status: 204 });

    await expect(browser.call('DELETE', path)).resolves.toMatchObject({ status: 204 });

    await expect(browser.call('GET', path)).resolves.toMatchObject({ data: { subscription: null } });
  });
});
