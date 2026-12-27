import { describe, expect, it } from 'vitest';

import { challengeId, routerFixture, user } from '../../tests/support/auth-router';

import { authConfig } from './shared/config';

const origin = 'https://vault.example.test';
const authOrigin = 'https://auth.example.test';
const appOrigin = 'https://app.example.test';
const config = authConfig({
  origin,
  authOrigin,
  appOrigin,
  secret: 'synthetic-session-secret-with-32-bytes',
});

describe('split API surfaces', () => {
  it('mounts observability on app and unlock passkeys on vault', async () => {
    const app = routerFixture(config, 'app');
    const vault = routerFixture(config, 'vault');
    const auth = routerFixture(config, 'auth');
    const unlockPath = '/vault/unlock-passkeys';
    const observabilityPath = '/admin/observability';

    await expect(auth.dispatch('GET', unlockPath, undefined, { origin: authOrigin })).resolves.toMatchObject({
      status: 404,
    });

    await expect(app.dispatch('GET', unlockPath, undefined, { origin: appOrigin, user })).resolves.toMatchObject({
      status: 404,
    });

    await expect(vault.dispatch('GET', unlockPath)).resolves.toMatchObject({ status: 401 });

    await expect(vault.dispatch('GET', unlockPath, undefined, { user })).resolves.toMatchObject({ status: 200 });

    expect(vault.passkeys.list).toHaveBeenCalledExactlyOnceWith(user);

    await expect(app.dispatch('GET', observabilityPath, undefined, { origin: appOrigin, user })).resolves.toMatchObject(
      {
        status: 403,
        headers: { 'cache-control': 'private, no-store' },
      },
    );

    await expect(vault.dispatch('GET', observabilityPath, undefined, { user })).resolves.toMatchObject({ status: 404 });

    await expect(auth.dispatch('GET', observabilityPath, undefined, { origin: authOrigin })).resolves.toMatchObject({
      status: 404,
    });
  });

  it('reserves passkey ceremonies for Vault and password sign-in for Auth', async () => {
    const app = routerFixture(config, 'app');
    const vault = routerFixture(config, 'vault');
    const registration = '/auth/passkeys/combined/registration/options';
    const body = { email: user.email };

    await expect(app.dispatch('POST', registration, body, { origin: appOrigin })).resolves.toMatchObject({
      status: 403,
    });

    await expect(app.dispatch('POST', registration, body, { origin: appOrigin, user })).resolves.toMatchObject({
      status: 403,
    });

    await expect(vault.dispatch('POST', registration, body)).resolves.toMatchObject({ status: 200 });

    await expect(
      app.dispatch('POST', '/auth/password/sign-in', {}, { origin: appOrigin, user }),
    ).resolves.toMatchObject({
      status: 403,
      body: { error: 'permission_denied' },
    });
  });

  it('reports only whether a local agent session exists and keeps browser approval on auth', async () => {
    const vault = routerFixture(config, 'vault');
    const app = routerFixture(config, 'app');
    const endpoint = '/vault/agent/status';

    await expect(app.dispatch('GET', endpoint, undefined, { origin: appOrigin, user })).resolves.toMatchObject({
      status: 404,
    });

    await expect(vault.dispatch('GET', endpoint)).resolves.toMatchObject({ status: 401 });

    vault.sessions.listSessions
      .mockResolvedValueOnce([{ method: 'passkey' }])
      .mockResolvedValueOnce([{ method: 'passkey' }, { method: 'local-agent' }]);

    for (const signedIn of [false, true]) {
      await expect(vault.dispatch('GET', endpoint, undefined, { user })).resolves.toMatchObject({
        status: 200,
        headers: { 'cache-control': 'no-store' },
        body: { signedIn },
      });
    }

    const approval = '/vault/agent/device-approval/request';
    const email = 'synthetic@example.test';
    const pending = { requestId: challengeId, userCode: '000001', expiresAt: new Date().toISOString() };

    vault.devices.request.mockResolvedValue(pending);

    await expect(vault.dispatch('POST', approval, { email })).resolves.toMatchObject({ status: 403 });

    await expect(vault.dispatch('POST', approval, { email, kind: 'local-agent' })).resolves.toMatchObject({
      status: 201,
      body: { ...pending, reviewOrigin: appOrigin },
    });

    await expect(
      vault.dispatch('POST', '/vault/agent/device-approval/approve', { requestId: challengeId }, { user }),
    ).resolves.toMatchObject({ status: 404 });

    expect(vault.devices.request).toHaveBeenCalledExactlyOnceWith('synthetic-session', email, 'local-agent');
  });
});
