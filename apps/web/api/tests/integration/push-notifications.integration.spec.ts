import { randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { json } from 'node:stream/consumers';

import { authSchema, notificationSchema, vaultSchema } from '@visomi-stack/backend-db';
import {
  legacyVaultProduct,
  niveVaultProduct,
  vaultProductHeader,
  vaultProductProtocol,
} from '@visomi-stack/shared-db';
import { eq, sql } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { Cookie } from 'express-session';
import { expect, it } from 'vitest';

import { Access } from '../../src/access/service';
import { SessionResponses } from '../../src/auth/sessions/response';
import { lockSession, principal } from '../../src/auth/shared/identity';
import { PushNotifications } from '../../src/notifications/service';
import { authService } from '../support/injection';

import { password } from './support/auth';
import { pushFixture, pushPath as path, pushRegistration as registration } from './support/push';

const { pushSubscriptions } = notificationSchema;
const { sessions, users } = authSchema;
const { fixture, webPush, sender, lines, spans, sidFor } = pushFixture();

function notifications() {
  return new PushNotifications(fixture.db, webPush, sender);
}

async function login(email: string) {
  const browser = await fixture.client();
  const start = await browser.call('POST', '/password/sign-in', { email, password });

  expect(start.status).toBe(202);

  await expect(
    browser.call('POST', '/password/verify', {
      flowId: start.data.flowId,
      factor: { kind: 'email', code: fixture.lastCode(email) },
    }),
  ).resolves.toMatchObject({ status: 200 });

  return browser;
}

it('guards reads and mutations with full browser authorization, CSRF and origin', async () => {
  const browser = await fixture.client();
  const input = registration();

  await expect(browser.call('GET', path)).resolves.toMatchObject({ status: 401 });

  const created = await browser.call('POST', '/password/sign-up', { email: `${randomUUID()}@example.test`, password });

  expect(created.status).toBe(201);

  await expect(browser.call('PUT', path, input)).resolves.toMatchObject({ status: 403 });

  const account = await fixture.signup();

  await expect(account.browser.call('PUT', path, input, { 'x-csrf-token': 'synthetic-wrong' })).resolves.toMatchObject({
    status: 403,
  });

  await expect(
    account.browser.call('PUT', path, input, { origin: 'https://another.example.test' }),
  ).resolves.toMatchObject({ status: 403 });

  const url = new URL(path, fixture.origin);
  const readWithHost = async (host: string) => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest(url, { headers: { host, cookie: account.browser.cookie, origin: fixture.origin } }, resolve)
        .on('error', reject)
        .end();
    });
    const data = await json(response);

    return { status: response.statusCode, data };
  };

  await expect(readWithHost(url.host)).resolves.toMatchObject({ status: 200 });

  await expect(readWithHost('another.example.test')).resolves.toMatchObject({
    status: 403,
    data: { error: 'permission_denied' },
  });

  for (const site of ['same-site', 'cross-site']) {
    await expect(account.browser.call('GET', path, undefined, { 'sec-fetch-site': site })).resolves.toMatchObject({
      status: 403,
      data: { error: 'permission_denied' },
    });
  }

  await expect(
    account.browser.call('PUT', path, { ...input, endpoint: 'https://127.0.0.1/push' }),
  ).resolves.toMatchObject({ status: 400 });

  const sid = await sidFor(account.browser.csrf);

  await fixture.db
    .update(sessions)
    .set({
      sess: sql`jsonb_set(${sessions.sess}, '{passport,user,method}', '"local-agent"')`,
    })
    .where(eq(sessions.sid, sid));

  await expect(account.browser.call('GET', path)).resolves.toMatchObject({ status: 403 });

  await expect(account.browser.call('POST', `${path}/test`, {})).resolves.toMatchObject({ status: 403 });
});

it('takes over an endpoint atomically and tests only the current session under a persistent limit', async () => {
  const first = await fixture.signup();
  const second = await fixture.signup();
  const input = registration();
  const before = await first.browser.call('GET', path);

  expect(before.data).toEqual({ publicKey: webPush.publicKey, subscription: null, paymentReminders: true });
  expect(before.response.headers.get('cache-control')).toContain('no-store');

  await expect(first.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

  await expect(first.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

  await expect(second.browser.call('PUT', path, { ...input, locale: 'es' })).resolves.toMatchObject({ status: 204 });

  await expect(first.browser.call('GET', path)).resolves.toMatchObject({ data: { subscription: null } });

  await expect(second.browser.call('GET', path)).resolves.toMatchObject({
    data: {
      subscription: {
        endpoint: input.endpoint,
        locale: 'es',
      },
    },
  });

  const job = randomUUID();
  const push = notifications();

  await expect(push.jobFinished(first.userId, job)).resolves.toEqual({ sent: 0, expired: 0, failed: 0 });

  expect(sender).not.toHaveBeenCalled();

  await expect(push.jobFinished(second.userId, job)).resolves.toEqual({ sent: 1, expired: 0, failed: 0 });

  expect(sender.mock.calls[0][2]).toEqual({ v: 1, kind: 'job-finished', job });

  await first.browser.call('POST', '/logout', {});

  await expect(second.browser.call('POST', `${path}/test`, {})).resolves.toMatchObject({ status: 204 });

  const rawError = new Error(`synthetic provider failure ${input.endpoint} ${input.keys.auth}`);

  sender.mockRejectedValueOnce(rawError);
  const failure = await second.browser.call('POST', `${path}/test`, {});

  expect(failure.status).toBe(503);
  expect(failure.data).toEqual({ error: 'push_unavailable' });

  await expect(second.browser.call('POST', `${path}/test`, {})).resolves.toMatchObject({ status: 429 });

  expect(sender.mock.calls.slice(1).map((call) => call[2])).toEqual([
    { v: 1, kind: 'test' },
    { v: 1, kind: 'test' },
  ]);

  const report = lines.join('') + JSON.stringify(spans.getFinishedSpans().map((span) => span.attributes));

  expect(report).toContain('api.notifications.push.test');

  for (const privateValue of [
    input.endpoint,
    ...Object.values(input.keys),
    first.userId,
    second.userId,
    job,
    second.browser.cookie,
  ]) {
    expect(report.includes(privateValue)).toBe(false);
  }
});

it('removes a subscription on logout or remote session close', async () => {
  const account = await fixture.signup();
  const other = await login(account.email);
  const first = registration();
  const second = registration();

  await expect(account.browser.call('PUT', path, first)).resolves.toMatchObject({ status: 204 });

  await expect(other.call('PUT', path, second)).resolves.toMatchObject({ status: 204 });

  await expect(account.browser.call('POST', '/sessions/revoke-others', {})).resolves.toMatchObject({ status: 204 });

  await expect(notifications().jobWaiting(account.userId, randomUUID())).resolves.toEqual({
    sent: 1,
    expired: 0,
    failed: 0,
  });

  expect(sender.mock.calls[0][1].endpoint).toBe(first.endpoint);

  await expect(account.browser.call('POST', '/logout', {})).resolves.toMatchObject({ status: 204 });

  await expect(
    fixture.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, account.userId)),
  ).resolves.toEqual([]);
});

it('keeps a subscription after same-account password step-up and rejects the retired session', async () => {
  const account = await fixture.signup();
  const old = account.browser.cookie;
  const sid = await sidFor(account.browser.csrf);
  const input = registration();

  await expect(account.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

  const started = await account.browser.call('POST', '/reauth/password/start', { password });

  expect(started.status).toBe(202);

  await expect(
    account.browser.call('POST', '/reauth/password/complete', {
      flowId: started.data.flowId,
      factor: { kind: 'email', code: fixture.lastCode(account.email) },
    }),
  ).resolves.toMatchObject({ status: 200 });

  expect(account.browser.cookie).not.toBe(old);

  await expect(account.browser.call('GET', path)).resolves.toMatchObject({
    data: { subscription: { endpoint: input.endpoint } },
  });

  await expect(account.browser.call('GET', path, undefined, { cookie: old })).resolves.toMatchObject({ status: 401 });

  await expect(
    fixture.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.sessionId, sid)),
  ).resolves.toEqual([]);
});

it('moves subscriptions inside staged rotation only for the same account', async () => {
  const first = await fixture.signup();
  const next = await fixture.signup();
  const input = registration();
  const sid = await sidFor(first.browser.csrf);
  const responses = authService(SessionResponses, fixture.db, fixture.runtime.config);

  await expect(first.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

  const [owner] = await fixture.db.select().from(users).where(eq(users.id, first.userId));
  const [other] = await fixture.db.select().from(users).where(eq(users.id, next.userId));
  const current = principal(owner, 'password');
  const rotate = (previous: string, user: typeof current) =>
    fixture.db.transaction(async (tx) => {
      await lockSession(tx, previous);

      const request = { sessionID: previous, session: { cookie: new Cookie() }, user: current } as Request;

      await responses.stageRotation(tx, request, {} as Response, user);
    });

  await rotate(sid, current);

  const [moved] = await fixture.db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, input.endpoint));

  expect(moved.sessionId).not.toBe(sid);

  await rotate(moved.sessionId, principal(other, 'password'));

  await expect(
    fixture.db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, input.endpoint)),
  ).resolves.toEqual([]);
});

it.each([legacyVaultProduct, niveVaultProduct])(
  'validates and revokes a %s Personal browser device',
  async (product) => {
    const account = await fixture.signup();
    const [user] = await fixture.db.select().from(users).where(eq(users.id, account.userId));
    const access = Access.vault(fixture.db);
    const sessionId = await sidFor(account.browser.csrf);
    const workspace = await access.startVault({ sessionId, principal: principal(user, 'password') }, {}, product);
    const { tenantId, scopeId } = workspace!;
    const deviceId = randomUUID();

    await fixture.db
      .insert(vaultSchema.keyScopes)
      .values({ tenantId, scopeId, domain: 'private-resources' })
      .onConflictDoNothing();

    await fixture.db.insert(vaultSchema.keyDevices).values({
      tenantId,
      scopeId,
      domain: 'private-resources',
      id: deviceId,
      ownerId: account.userId,
      signing: 'synthetic-public-signing',
      encryption: 'synthetic-public-encryption',
    });

    const input = { ...registration(), vaultDeviceId: deviceId };
    const other = await fixture.signup();
    const headers = { [vaultProductHeader]: vaultProductProtocol };
    const body = product === niveVaultProduct ? { ...input, vaultProduct: product } : input;

    await expect(other.browser.call('PUT', path, body, headers)).resolves.toMatchObject({ status: 403 });

    await expect(
      account.browser.call('PUT', path, { ...registration(), vaultProduct: product }, headers),
    ).resolves.toMatchObject({ status: 400 });

    if (product === niveVaultProduct) {
      await expect(account.browser.call('PUT', path, input, headers)).resolves.toMatchObject({ status: 425 });

      await expect(account.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 425 });
    } else {
      await expect(account.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

      await expect(
        account.browser.call('PUT', path, { ...input, vaultProduct: niveVaultProduct }, headers),
      ).resolves.toMatchObject({ status: 425 });
    }

    await expect(account.browser.call('PUT', path, body, headers)).resolves.toMatchObject({ status: 204 });

    if (product === niveVaultProduct) {
      await expect(account.browser.call('PUT', path, registration())).resolves.toMatchObject({ status: 425 });

      await expect(account.browser.call('DELETE', path)).resolves.toMatchObject({ status: 425 });
    }

    await fixture.db
      .update(vaultSchema.keyDevices)
      .set({ revokedAt: new Date() })
      .where(eq(vaultSchema.keyDevices.id, deviceId));

    await expect(account.browser.call('GET', path)).resolves.toMatchObject({ data: { subscription: null } });

    await expect(account.browser.call('PUT', path, body, headers)).resolves.toMatchObject({ status: 403 });
  },
);

it('skips expired and stale-version principals at delivery time', async () => {
  const one = await fixture.signup();
  const other = await login(one.email);
  const input = registration();

  await expect(one.browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });

  await expect(other.call('PUT', path, registration())).resolves.toMatchObject({ status: 204 });

  const firstSid = await sidFor(one.browser.csrf);

  await fixture.db
    .update(sessions)
    .set({ expire: new Date(0) })
    .where(eq(sessions.sid, firstSid));

  await expect(notifications().jobFinished(one.userId, randomUUID())).resolves.toEqual({
    sent: 1,
    expired: 0,
    failed: 0,
  });

  expect(sender.mock.calls[0][1].endpoint).not.toBe(input.endpoint);

  await fixture.db
    .update(users)
    .set({ authVersion: sql`${users.authVersion} + 1` })
    .where(eq(users.id, one.userId));

  sender.mockClear();

  await expect(notifications().jobWaiting(one.userId, randomUUID())).resolves.toEqual({
    sent: 0,
    expired: 0,
    failed: 0,
  });

  expect(sender).not.toHaveBeenCalled();
});

it('removes 404 and 410 subscriptions while retaining failed ones and delivering to the rest', async () => {
  const account = await fixture.signup();
  const gone = registration();
  const missing = registration();
  const keep = registration();
  const working = registration();

  for (const input of [gone, missing, keep, working]) {
    const browser = await login(account.email);

    await expect(browser.call('PUT', path, input)).resolves.toMatchObject({ status: 204 });
  }

  const statuses = new Map([
    [gone.endpoint, 410],
    [missing.endpoint, 404],
    [keep.endpoint, 503],
  ]);

  sender.mockImplementation(async (_config, { endpoint }) => statuses.get(endpoint) ?? 201);

  const job = randomUUID();

  await expect(notifications().jobWaiting(account.userId, job)).resolves.toEqual({ sent: 1, expired: 2, failed: 1 });

  expect(
    sender.mock.calls.every((call) => JSON.stringify(call[2]) === JSON.stringify({ v: 1, kind: 'job-waiting', job })),
  ).toBe(true);
  const live = await fixture.db
    .select({ endpoint: pushSubscriptions.endpoint })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, account.userId));

  expect(live.map(({ endpoint }) => endpoint).sort()).toEqual([keep.endpoint, working.endpoint].sort());
});

it('reports no public key and refuses mutations without Web Push keys', async () => {
  const account = await fixture.signup();
  const sid = await sidFor(account.browser.csrf);
  const disabled = new PushNotifications(fixture.db);

  await expect(disabled.status(sid, account.userId)).resolves.toEqual({ publicKey: null, subscription: null });

  await expect(disabled.remove(sid, account.userId)).rejects.toMatchObject({ status: 503, code: 'push_unavailable' });

  await expect(disabled.test(sid, account.userId)).rejects.toMatchObject({ status: 503, code: 'push_unavailable' });
});

it('reports missing and expired test subscriptions and removes an active subscription on request', async () => {
  const { browser } = await fixture.signup();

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
