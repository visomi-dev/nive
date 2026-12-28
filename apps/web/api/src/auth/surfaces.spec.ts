import { expect, it } from 'vitest';

import { challengeId, routerFixture, user } from '../../tests/support/auth-router';

import { authConfig } from './shared/config';

const origin = 'https://www.example.test';
const runtimeOrigin = 'https://vault.example.test';
const config = authConfig({ origin, runtimeOrigin, secret: 'synthetic-session-secret-with-32-bytes' });

it('keeps vault, admin and anonymous-only routes under their existing authorization', async () => {
  const app = routerFixture(config, true);
  const unlock = '/vault/unlock-passkeys';
  const admin = '/admin/observability';
  const unverified = { ...user, level: 'unverified' as const, emailVerified: false };

  await expect(app.dispatch('GET', unlock)).resolves.toMatchObject({ status: 401 });

  await expect(app.dispatch('GET', unlock, undefined, { user: unverified })).resolves.toMatchObject({ status: 403 });

  await expect(app.dispatch('GET', unlock, undefined, { user })).resolves.toMatchObject({ status: 200 });

  expect(app.passkeys.list).toHaveBeenCalledExactlyOnceWith(user);

  await expect(app.dispatch('GET', admin, undefined, { user })).resolves.toMatchObject({
    status: 403,
    headers: { 'cache-control': 'private, no-store' },
  });

  const registration = '/auth/passkeys/combined/registration/options';

  await expect(app.dispatch('POST', registration, { email: user.email })).resolves.toMatchObject({ status: 200 });

  await expect(app.dispatch('POST', '/auth/password/sign-in', {}, { user })).resolves.toMatchObject({
    status: 403,
    body: { error: 'anonymous_session_required' },
  });
});

it('reports whether a local agent session exists and directs runtime approval to the site', async () => {
  const app = routerFixture(config, true);
  const endpoint = '/vault/agent/status';

  await expect(app.dispatch('GET', endpoint)).resolves.toMatchObject({ status: 401 });

  app.sessions.listSessions
    .mockResolvedValueOnce([{ method: 'passkey' }])
    .mockResolvedValueOnce([{ method: 'passkey' }, { method: 'local-agent' }]);

  for (const signedIn of [false, true]) {
    await expect(app.dispatch('GET', endpoint, undefined, { user })).resolves.toMatchObject({
      status: 200,
      headers: { 'cache-control': 'no-store' },
      body: { signedIn },
    });
  }

  const approval = '/vault/agent/device-approval/request';
  const email = 'synthetic@example.test';
  const pending = { requestId: challengeId, userCode: '000001', expiresAt: new Date().toISOString() };

  app.devices.request.mockResolvedValue(pending);

  await expect(app.dispatch('POST', approval, { email }, { origin: runtimeOrigin })).resolves.toMatchObject({
    status: 403,
  });

  await expect(
    app.dispatch('POST', approval, { email, kind: 'local-agent' }, { origin: runtimeOrigin }),
  ).resolves.toMatchObject({
    status: 201,
    body: { ...pending, reviewOrigin: origin },
  });

  expect(app.devices.request).toHaveBeenCalledExactlyOnceWith('synthetic-session', email, 'local-agent');
});
