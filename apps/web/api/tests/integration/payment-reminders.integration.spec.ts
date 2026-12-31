import { randomUUID } from 'node:crypto';

import { PushDelivery, sendDuePaymentReminders } from '@nive/backend-notifications';
import { authSchema, notificationSchema, persistenceSchema, vaultSchema } from '@visomi-stack/backend-db';
import { paymentReminderLimit } from '@visomi-stack/shared-db';
import { and, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';

import { pushFixture, pushPath as path, pushRegistration as registration } from './support/push';
import { reminderBackupObjects, reminderRuntime } from './support/runtime-reminders';

const { paymentReminders } = notificationSchema;
const { sessions, users } = authSchema;
const { memberships, grants, scopes, tenants } = persistenceSchema;
const { keyDevices, keyScopes } = vaultSchema;
const { fixture, webPush, sender, lines, spans, observability, sidFor } = pushFixture(reminderBackupObjects);

const payments = '/notifications/payment-reminders';
const futureSchedule = {
  localDate: '2099-01-31',
  localTime: '09:00',
  timeZone: 'America/New_York',
  repeat: 'monthly',
} as const;

it('uses a signed Personal runtime to manage only its own schedules and report notification availability', async () => {
  const account = await fixture.signup();
  const other = await fixture.signup();
  const agent = await reminderRuntime(fixture, account);
  const otherAgent = await reminderRuntime(fixture, other);
  const reference = randomUUID();
  const save = { action: 'save', reference, schedule: futureSchedule } as const;

  await expect(agent.recognize()).resolves.toMatchObject({ status: 200 });

  await expect(otherAgent.recognize()).resolves.toMatchObject({ status: 200 });

  await expect(other.browser.call('PUT', path, registration())).resolves.toMatchObject({ status: 204 });

  await expect(agent.call({ action: 'list' })).resolves.toMatchObject({
    status: 200,
    data: { version: 1, enabled: true, hasNotifications: false, reminders: [] },
  });

  await expect(agent.call(save)).resolves.toMatchObject({
    status: 200,
    data: { reminders: [{ reference, ...futureSchedule }] },
  });

  await expect(account.browser.call('PUT', path, registration())).resolves.toMatchObject({ status: 204 });

  await expect(agent.call({ ...save, schedule: { ...futureSchedule, repeat: 'none' } })).resolves.toMatchObject({
    status: 200,
    data: { hasNotifications: true, reminders: [{ reference, repeat: 'none' }] },
  });

  await expect(otherAgent.runtime.call('POST', agent.path, otherAgent.signed(save))).resolves.toMatchObject({
    status: 403,
  });

  await expect(otherAgent.call({ action: 'paid', reference })).resolves.toMatchObject({ status: 404 });

  await expect(otherAgent.call({ action: 'remove', reference })).resolves.toMatchObject({ status: 200 });

  await expect(otherAgent.call({ action: 'list' })).resolves.toMatchObject({ data: { reminders: [] } });

  await expect(agent.call({ action: 'paid', reference })).resolves.toMatchObject({
    data: { reviewed: false, reminders: [{ reference, awaitingReview: false }] },
  });

  const claim = () =>
    fixture.db
      .update(paymentReminders)
      .set({ claimedAt: new Date(), nextSendAt: null })
      .where(eq(paymentReminders.reference, reference));

  await claim();

  await expect(agent.call({ action: 'tomorrow', reference })).resolves.toMatchObject({
    status: 200,
    data: { reviewed: true, reminders: [{ reference, awaitingReview: false, nextSendAt: expect.any(String) }] },
  });

  await claim();

  await expect(agent.call({ action: 'paid', reference })).resolves.toMatchObject({
    status: 200,
    data: { reviewed: true, reminders: [] },
  });

  await expect(agent.call(save)).resolves.toMatchObject({ status: 200 });

  await expect(agent.call({ action: 'remove', reference })).resolves.toMatchObject({ status: 200 });

  const browserSession = await sidFor(account.browser.csrf);

  await fixture.db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.sid, browserSession));

  await expect(agent.call({ action: 'list' })).resolves.toMatchObject({
    data: { hasNotifications: false, reminders: [] },
  });

  const telemetry = lines.join('') + JSON.stringify(spans.getFinishedSpans().map((span) => span.attributes));

  expect(telemetry).toContain('api.notifications.payment_reminders.runtime');
  expect(telemetry).not.toContain(reference);
  expect(telemetry).not.toContain(futureSchedule.timeZone);
});

it('requires a current local-agent writer and keeps browser notification routes closed', async () => {
  const account = await fixture.signup();
  const agent = await reminderRuntime(fixture, account);
  const reference = randomUUID();
  const save = { action: 'save', reference, schedule: futureSchedule } as const;
  const signed = agent.signed(save);
  const device = eq(keyDevices.id, agent.deviceId);
  const member = and(eq(memberships.tenantId, agent.target.tenantId), eq(memberships.userId, account.userId));

  await expect(agent.recognize()).resolves.toMatchObject({ status: 200 });

  await expect(account.browser.call('POST', agent.path, signed)).resolves.toMatchObject({ status: 403 });

  await expect(agent.runtime.call('POST', agent.path, signed, { 'x-csrf-token': 'wrong' })).resolves.toMatchObject({
    status: 403,
  });

  await expect(
    agent.runtime.call('POST', agent.path, signed, { origin: 'https://example.test' }),
  ).resolves.toMatchObject({ status: 403 });

  await expect(agent.runtime.call('POST', agent.path, agent.signed(save, 'other-session'))).resolves.toMatchObject({
    status: 400,
  });

  await expect(
    agent.runtime.call('POST', agent.path, { ...signed, command: { ...save, reference: randomUUID() } }),
  ).resolves.toMatchObject({ status: 400 });

  await expect(
    agent.runtime.call('POST', agent.path, { ...signed, command: { ...save, debtName: 'Synthetic debt' } }),
  ).resolves.toMatchObject({ status: 400 });

  await expect(agent.runtime.call('POST', agent.path, { ...signed, version: 2 })).resolves.toMatchObject({
    status: 400,
  });

  for (const [method, route, input] of [
    ['GET', path, undefined],
    ['PUT', path, registration()],
    ['DELETE', path, undefined],
    ['POST', `${path}/test`, {}],
    ['PUT', `${payments}/${reference}`, futureSchedule],
  ] as const) {
    await expect(agent.runtime.call(method, route, input)).resolves.toMatchObject({ status: 403 });
  }

  await fixture.db.update(keyDevices).set({ localAgent: false }).where(device);

  await expect(agent.call(save)).resolves.toMatchObject({ status: 403, data: { error: 'device_approval_required' } });

  await expect(agent.recognize()).resolves.toMatchObject({ status: 200 });

  const scope = eq(scopes.id, agent.target.scopeId);
  const tenant = eq(tenants.id, agent.target.tenantId);
  const key = eq(keyScopes.scopeId, agent.target.scopeId);

  await fixture.db.update(keyScopes).set({ phase: 'rotating' }).where(key);

  await expect(agent.call(save)).resolves.toMatchObject({ status: 409, data: { error: 'rotation_required' } });

  await fixture.db.update(keyScopes).set({ phase: 'ready' }).where(key);

  await fixture.db.update(scopes).set({ objectBackup: false }).where(scope);

  await expect(agent.call(save)).resolves.toMatchObject({ status: 403 });

  await fixture.db.update(scopes).set({ objectBackup: true }).where(scope);

  await fixture.db.update(tenants).set({ vaultKind: 'family' }).where(tenant);

  await expect(agent.call(save)).resolves.toMatchObject({ status: 403 });

  await fixture.db.update(tenants).set({ vaultKind: 'personal' }).where(tenant);

  await fixture.db.update(memberships).set({ owner: false }).where(member);

  await fixture.db.insert(grants).values({ ...agent.target, userId: account.userId, role: 'viewer' });

  await expect(agent.call(save)).resolves.toMatchObject({ status: 403, data: { error: 'scope_access_denied' } });

  await fixture.db.update(grants).set({ role: 'editor' }).where(eq(grants.scopeId, agent.target.scopeId));

  await expect(agent.call(save)).resolves.toMatchObject({ status: 403 });

  await fixture.db.update(memberships).set({ owner: true }).where(member);

  await fixture.db.update(keyDevices).set({ revokedAt: new Date() }).where(device);

  await expect(agent.call(save)).resolves.toMatchObject({ status: 403, data: { error: 'device_approval_required' } });

  await fixture.db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.sid, agent.sessionId));

  await expect(agent.call(save)).resolves.toMatchObject({ status: 401 });

  await expect(account.browser.call('GET', payments)).resolves.toMatchObject({ data: [] });
});

it('validates the schedule, canonical references and the owner boundary', async () => {
  const account = await fixture.signup();
  const other = await fixture.signup();
  const browser = await fixture.client();
  const reference = randomUUID();
  const target = `${payments}/${reference}`;

  await expect(browser.call('GET', payments)).resolves.toMatchObject({ status: 401 });

  await expect(account.browser.call('PUT', target, futureSchedule, { 'x-csrf-token': 'wrong' })).resolves.toMatchObject(
    {
      status: 403,
    },
  );

  await expect(
    account.browser.call('GET', payments, undefined, { 'sec-fetch-site': 'cross-site' }),
  ).resolves.toMatchObject({
    status: 403,
  });

  for (const id of ['14ce4e48-c806-5ccf-8228-527d8aeb4b54', reference.toUpperCase()]) {
    await expect(account.browser.call('PUT', `${payments}/${id}`, futureSchedule)).resolves.toMatchObject({
      status: 400,
    });
  }

  for (const schedule of [
    { ...futureSchedule, localDate: '0001-01-01' },
    { ...futureSchedule, localDate: '9999-01-01' },
    { ...futureSchedule, localDate: '2099-02-29' },
    { ...futureSchedule, localTime: '24:00' },
    { ...futureSchedule, timeZone: '+06:00' },
    { ...futureSchedule, timeZone: 'Invalid/Test' },
    { ...futureSchedule, localDate: '2000-01-31' },
    { ...futureSchedule, name: 'Synthetic card', amount: 1500, dueDate: '2099-02-01' },
  ]) {
    await expect(account.browser.call('PUT', target, schedule)).resolves.toMatchObject({ status: 400 });
  }

  await expect(account.browser.call('PUT', target, futureSchedule)).resolves.toMatchObject({
    status: 200,
    data: { reference, ...futureSchedule, nextSendAt: '2099-01-31T14:00:00.000Z', originalDay: 31 },
  });

  await expect(other.browser.call('GET', payments)).resolves.toMatchObject({ status: 200, data: [] });

  await expect(account.browser.call('POST', `${target}/paid`, {})).resolves.toMatchObject({
    status: 200,
    data: { awaitingReview: false, reference },
  });

  await expect(other.browser.call('POST', `${target}/paid`, {})).resolves.toMatchObject({ status: 404 });

  await expect(other.browser.call('POST', `${target}/tomorrow`, {})).resolves.toMatchObject({ status: 404 });

  await expect(other.browser.call('DELETE', target)).resolves.toMatchObject({ status: 204 });

  const [row] = await fixture.db.select().from(paymentReminders).where(eq(paymentReminders.userId, account.userId));

  expect(row).toEqual({
    userId: account.userId,
    reference,
    ...futureSchedule,
    localTime: '09:00:00',
    originalDay: 31,
    nextSendAt: new Date('2099-01-31T14:00:00Z'),
    claimedAt: null,
  });

  await expect(other.browser.call('PUT', target, { ...futureSchedule, repeat: 'none' })).resolves.toMatchObject({
    status: 200,
  });

  await expect(account.browser.call('GET', payments)).resolves.toMatchObject({
    data: [expect.objectContaining({ reference, repeat: 'monthly' })],
  });

  await expect(account.browser.call('DELETE', target)).resolves.toMatchObject({ status: 204 });

  await expect(other.browser.call('GET', payments)).resolves.toMatchObject({
    data: [expect.objectContaining({ reference, repeat: 'none' })],
  });

  await fixture.db.delete(users).where(eq(users.id, other.userId));

  await expect(
    fixture.db.select().from(paymentReminders).where(eq(paymentReminders.userId, other.userId)),
  ).resolves.toEqual([]);
});

it('serializes concurrent creates at the owner limit and still permits replacement', async () => {
  const account = await fixture.signup();
  const existing = Array.from({ length: paymentReminderLimit - 1 }, () => ({
    ...futureSchedule,
    reference: randomUUID(),
    userId: account.userId,
    originalDay: 31,
    nextSendAt: new Date('2099-01-31T14:00:00Z'),
  }));

  await fixture.db.insert(paymentReminders).values(existing);

  const targets = [randomUUID(), randomUUID()].map((reference) => `${payments}/${reference}`);
  const responses = await Promise.all(targets.map((target) => account.browser.call('PUT', target, futureSchedule)));

  expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);

  await expect(
    account.browser.call('PUT', `${payments}/${existing[0].reference}`, { ...futureSchedule, localTime: '10:00' }),
  ).resolves.toMatchObject({ status: 200, data: { localTime: '10:00' } });

  await expect(
    account.browser.call('PUT', `${payments}/${existing[0].reference}`, {
      ...futureSchedule,
      localDate: '2099-02-28',
    }),
  ).resolves.toMatchObject({ status: 200, data: { localDate: '2099-02-28', originalDay: 28 } });
});

it('claims a due occurrence only once and only sends its kind and v4 reference', async () => {
  const account = await fixture.signup();
  const input = registration();
  const reference = randomUUID();
  const due = new Date(Date.now() - 60_000);
  const now = new Date();
  const target = `${payments}/${reference}`;

  await expect(account.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

  await fixture.db.insert(paymentReminders).values({
    userId: account.userId,
    reference,
    localDate: due.toISOString().slice(0, 10),
    localTime: due.toISOString().slice(11, 16),
    timeZone: 'UTC',
    repeat: 'monthly',
    originalDay: due.getUTCDate(),
    nextSendAt: due,
  });

  const run = () =>
    sendDuePaymentReminders(fixture.db, webPush, new PushDelivery(fixture.db, sender), AbortSignal.timeout(5000), {
      observeDelivery: (deliver) => observability.runJob(undefined, deliver, { logCorrelation: false }),
    });

  await Promise.all([run(), run(), run()]);

  expect(sender).toHaveBeenCalledTimes(1);
  expect(sender.mock.calls[0][2]).toEqual({ v: 1, kind: 'payment', reference });

  const [row] = await fixture.db.select().from(paymentReminders).where(eq(paymentReminders.reference, reference));

  expect(row.nextSendAt!.getTime()).toBeGreaterThan(now.getTime());
  expect(row.claimedAt).not.toBeNull();

  await expect(account.browser.call('POST', `${target}/paid`, {})).resolves.toMatchObject({
    status: 200,
    data: { awaitingReview: false, nextSendAt: row.nextSendAt!.toISOString() },
  });

  await run();

  expect(sender).toHaveBeenCalledTimes(1);

  const telemetry = lines.join('') + JSON.stringify(spans.getFinishedSpans().map((span) => span.attributes));

  expect(telemetry).toContain('api.notifications.payment_reminders.skip');

  for (const value of [reference, account.userId, row.localDate, row.timeZone, input.endpoint]) {
    expect(telemetry).not.toContain(value);
  }
});

it('sends nothing to revoked sessions or owners without subscriptions and skips stale occurrences', async () => {
  const revoked = await fixture.signup();
  const unsubscribed = await fixture.signup();
  const stale = await fixture.signup();
  const input = registration();

  await expect(revoked.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

  await expect(stale.browser.call('PUT', path, registration())).resolves.toMatchObject({ status: 204 });

  const sid = await sidFor(revoked.browser.csrf);

  await fixture.db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.sid, sid));

  await expect(revoked.browser.call('GET', payments)).resolves.toMatchObject({ status: 401 });

  const due = new Date(Date.now() - 60_000);
  const tooLate = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const inputFor = (userId: string, instant: Date) => ({
    userId,
    reference: randomUUID(),
    localDate: instant.toISOString().slice(0, 10),
    localTime: instant.toISOString().slice(11, 16),
    timeZone: 'UTC',
    repeat: 'none' as const,
    originalDay: instant.getUTCDate(),
    nextSendAt: instant,
  });
  const oneTime = inputFor(unsubscribed.userId, due);

  await fixture.db
    .insert(paymentReminders)
    .values([inputFor(revoked.userId, due), oneTime, inputFor(stale.userId, tooLate)]);

  await sendDuePaymentReminders(fixture.db, webPush, new PushDelivery(fixture.db, sender), AbortSignal.timeout(5000));

  expect(sender).not.toHaveBeenCalled();

  await expect(unsubscribed.browser.call('GET', payments)).resolves.toMatchObject({
    data: [expect.objectContaining({ reference: oneTime.reference, nextSendAt: null, awaitingReview: true })],
  });

  const target = `${payments}/${oneTime.reference}`;

  await expect(unsubscribed.browser.call('POST', `${target}/tomorrow`, {})).resolves.toMatchObject({
    status: 200,
    data: { repeat: 'none', awaitingReview: false, nextSendAt: expect.any(String) },
  });

  await fixture.db
    .update(paymentReminders)
    .set({ nextSendAt: due })
    .where(eq(paymentReminders.reference, oneTime.reference));

  await sendDuePaymentReminders(fixture.db, webPush, new PushDelivery(fixture.db, sender), AbortSignal.timeout(5000));

  await expect(unsubscribed.browser.call('POST', `${target}/paid`, {})).resolves.toMatchObject({ status: 204 });

  await expect(stale.browser.call('GET', payments)).resolves.toMatchObject({ data: [] });
});
