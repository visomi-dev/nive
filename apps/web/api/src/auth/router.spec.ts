import { HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  challengeId,
  credentialId,
  listedCredential,
  response,
  routerFixture,
  user,
} from '../../tests/support/auth-router';

import { authConfig } from './shared/config';
import { Google } from './google/service';
import { rateLimit } from './shared/security';
import type * as AuthSecurity from './shared/security';

vi.mock('./shared/security', async (importOriginal) => {
  const actual = await importOriginal<typeof AuthSecurity>();

  return {
    ...actual,
    rateLimit: vi.fn(() => (_request: Request, _response: Response, next: () => void) => next()),
  };
});

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.restoreAllMocks());

function googleRouterFixture() {
  return routerFixture(
    authConfig({
      origin: 'http://localhost',
      secret: 'synthetic-session-secret-with-32-bytes',
      googleClientId: 'synthetic-client',
      googleClientSecret: 'synthetic-client-secret',
    }),
  );
}

describe('authentication router decisions and delegation', () => {
  it('keeps vault passkey ceremonies and management scoped to the vault purpose', async () => {
    const origin = 'https://vault.example.test';
    const { dispatch, passkeys } = routerFixture(
      authConfig({ origin, secret: 'synthetic-session-secret-with-32-bytes' }),
    );
    const endpoint = '/vault/unlock-passkeys';
    const owner = { user, origin };
    const assertion = response;

    await expect(dispatch('GET', endpoint)).resolves.toMatchObject({ status: 401 });

    await expect(dispatch('POST', `${endpoint}/authentication/options`, {}, owner)).resolves.toMatchObject({
      status: 200,
    });

    await expect(
      dispatch('POST', `${endpoint}/authentication/verify`, { challengeId, response: assertion }, owner),
    ).resolves.toMatchObject({ status: 204 });

    await expect(dispatch('GET', endpoint, undefined, owner)).resolves.toMatchObject({ status: 200 });

    await expect(
      dispatch('PATCH', `${endpoint}/${credentialId}`, { label: 'Vault key' }, owner),
    ).resolves.toMatchObject({ status: 204 });

    await expect(dispatch('DELETE', `${endpoint}/${credentialId}`, undefined, owner)).resolves.toMatchObject({
      status: 204,
    });

    expect(passkeys.registrationOptions).not.toHaveBeenCalled();
    expect(passkeys.register).not.toHaveBeenCalled();
    expect(passkeys.vaultAuthenticationOptions).toHaveBeenCalledExactlyOnceWith('synthetic-session', user);
    expect(passkeys.verifyVaultAuthentication).toHaveBeenCalledExactlyOnceWith(
      'synthetic-session',
      user,
      challengeId,
      assertion,
    );
    expect(passkeys.list).toHaveBeenCalledExactlyOnceWith(user);
    expect(passkeys.rename).toHaveBeenCalledExactlyOnceWith('synthetic-session', user, credentialId, 'Vault key');
    expect(passkeys.revoke).toHaveBeenCalledExactlyOnceWith(
      'synthetic-session',
      user,
      credentialId,
      { origin, proof: undefined },
      false,
    );
    expect(passkeys.authenticate).not.toHaveBeenCalled();
  });

  it('clears the shared host-only cookie on sign-out', async () => {
    const origin = 'https://www.example.test';
    const fixture = routerFixture(authConfig({ origin, secret: 'synthetic-session-secret-with-32-bytes' }));
    const signOut = await fixture.dispatch('POST', '/logout', {}, { origin, user });

    expect(signOut.headers['set-cookie']).toEqual(expect.stringMatching(/^__Host-visomi\.sid=;/));
  });

  it('passes the app language to the email verification sender', async () => {
    const { dispatch, email } = routerFixture();
    const headers = { 'x-auth-locale': 'en', 'accept-language': 'es-MX' };

    const result = await dispatch('POST', '/email/request', {}, { user, headers });

    expect(result.status).toBe(202);
    expect(email.emailStart).toHaveBeenCalledExactlyOnceWith('synthetic-session', user, 'en', undefined);
  });

  it('keeps separately composed runtimes isolated when their routes run concurrently', async () => {
    const first = routerFixture();
    const second = routerFixture();

    first.passkeys.list.mockResolvedValue([{ ...listedCredential, label: 'First runtime' }]);
    second.passkeys.list.mockResolvedValue([{ ...listedCredential, label: 'Second runtime' }]);
    const [firstResponse, secondResponse] = await Promise.all([
      first.dispatch('GET', '/vault/unlock-passkeys', undefined, { user }),
      second.dispatch('GET', '/vault/unlock-passkeys', undefined, { user }),
    ]);

    expect(firstResponse.body).toEqual({ credentials: [{ ...listedCredential, label: 'First runtime' }] });
    expect(secondResponse.body).toEqual({ credentials: [{ ...listedCredential, label: 'Second runtime' }] });
    expect(first.passkeys.list).toHaveBeenCalledExactlyOnceWith(user);
    expect(second.passkeys.list).toHaveBeenCalledExactlyOnceWith(user);
  });

  it('reports disabled providers and leaves email enrollment available', async () => {
    const fixture = routerFixture();
    const providers = await fixture.dispatch('GET', '/providers');

    expect(providers.body).toMatchObject({ google: { enabled: false, clientId: null }, totp: false });
    const invalid = await fixture.dispatch('POST', '/google/start', { intent: 'unsupported' });

    expect(invalid.status).toBe(404);
    expect(invalid.body).toEqual({ error: 'google_disabled' });
    const pending = await fixture.dispatch(
      'POST',
      '/email/request',
      { email: 'synthetic@example.test' },
      { user: { ...user, email: null, level: 'unverified', emailVerified: false } },
    );

    expect(pending.status).toBe(202);
  });

  it('guards protected operations before validation or controller delegation', async () => {
    const fixture = googleRouterFixture();
    const operations = [
      ['POST', '/reauth/password/start'],
      ['POST', '/reauth/password/complete'],
      ['POST', '/password/add'],
      ['POST', '/password/change'],
      ['POST', '/password/remove'],
      ['POST', '/email/change/request'],
      ['POST', '/email/change/verify'],
      ['POST', '/device-approval/review'],
      ['POST', '/device-approval/approve'],
      ['POST', '/device-approval/deny'],
      ['DELETE', `/google/${credentialId}`],
      ['GET', '/methods'],
      ['GET', '/passkeys/vault-credentials'],
      ['GET', '/sessions'],
      ['DELETE', `/sessions/${credentialId}`],
      ['POST', '/sessions/revoke-others'],
      ['POST', '/totp/setup'],
      ['POST', '/totp/confirm'],
      ['DELETE', '/totp'],
      ['POST', '/recovery-codes/regenerate'],
    ];

    for (const [method, path] of operations) {
      const missing = await fixture.dispatch(method, path, {});
      const unverified = await fixture.dispatch(
        method,
        path,
        {},
        { user: { ...user, level: 'unverified', emailVerified: false } },
      );

      expect(missing.body, path).toEqual({ error: 'authentication_required' });
      expect(missing.status, path).toBe(401);
      expect(unverified.body, path).toEqual({ error: 'account_verification_required' });
      expect(unverified.status, path).toBe(403);
    }
    for (const path of ['/email/request', '/email/verify', '/recovery/password', '/recovery/password/complete']) {
      const missing = await fixture.dispatch('POST', path, {});

      expect(missing.status, path).toBe(401);
    }
    expect(fixture.passkeys.vaultCredentialIds).not.toHaveBeenCalled();
  });

  it('selects Google access middleware by intent while leaving malformed requests to the contract', async () => {
    const start = vi.spyOn(Google.prototype, 'start').mockResolvedValue({
      authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    });
    const fixture = googleRouterFixture();

    for (const intent of [undefined, null, 'login']) {
      const anonymous = await fixture.dispatch('POST', '/google/start', { intent });
      const signedIn = await fixture.dispatch('POST', '/google/start', { intent }, { user });

      expect(anonymous.status).toBe(201);
      expect(signedIn.body).toEqual({ error: 'anonymous_session_required' });
    }
    for (const intent of ['link', 'reauth']) {
      const missing = await fixture.dispatch('POST', '/google/start', { intent });
      const signedIn = await fixture.dispatch('POST', '/google/start', { intent }, { user });

      expect(missing.status).toBe(401);
      expect(signedIn.status).toBe(201);
    }
    const missingBody = await fixture.dispatch('POST', '/google/start');
    const invalidIntent = await fixture.dispatch('POST', '/google/start', { intent: 42 });

    expect(missingBody.status).toBe(400);
    expect(invalidIntent.body).toEqual({ error: 'intent_invalid' });
    expect(start).toHaveBeenCalledTimes(5);
  });

  it('uses the runtime database as the only rate-limit source', () => {
    const fixture = routerFixture();

    expect(rateLimit).toHaveBeenCalledExactlyOnceWith(
      fixture.requestLimits,
      expect.objectContaining({ vaultRpId: 'localhost' }),
    );
  });

  it('allows an initialized anonymous session and returns only public session fields', async () => {
    const fixture = routerFixture();
    const anonymous = await fixture.dispatch('GET', '/session');
    const authenticated = await fixture.dispatch('GET', '/session', undefined, { user });

    expect(anonymous.body).toMatchObject({ authenticated: false, user: null, csrfToken: 'synthetic_csrf' });
    expect(authenticated.body).toMatchObject({
      authenticated: true,
      user: { id: user.id },
      csrfToken: 'synthetic_csrf',
    });
    expect(anonymous.headers['cache-control']).toBe('no-store');
    expect(fixture.save).toHaveBeenCalledTimes(2);
  });

  it('requires inherited initialization before session persistence or passkey work', async () => {
    const fixture = routerFixture();

    fixture.requireInitialized.mockImplementation((_request, _response, next) =>
      next(new HttpError(503, 'auth_initialization_missing')),
    );
    const result = await fixture.dispatch('GET', '/session');

    expect(result.status).toBe(503);
    expect(result.body).toEqual({ error: 'auth_initialization_missing' });
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it('delegates authentication and rotates CSRF only after a verified principal is returned', async () => {
    const fixture = routerFixture();
    const result = await fixture.dispatch('POST', '/passkeys/combined/authentication/verify', {
      challengeId,
      response,
    });

    expect(fixture.passkeys.authenticate).toHaveBeenCalledExactlyOnceWith('synthetic-session', challengeId, response, {
      intent: undefined,
    });
    expect(fixture.logIn).toHaveBeenCalledWith(user, expect.any(Function));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ authenticated: true, user: { id: user.id }, csrfToken: expect.any(String) });
  });

  it.each([
    ['POST', '/passkeys/combined/registration/options', { userId: user.id }],
    ['POST', '/passkeys/combined/registration/options', { email: user.email, unexpected: true }],
    ['POST', '/passkeys/combined/authentication/options', []],
    ['POST', '/passkeys/combined/registration/verify', { challengeId: 'invalid', response }],
    ['POST', '/passkeys/combined/registration/verify', { challengeId, response, label: ' ' }],
    ['POST', '/passkeys/combined/registration/verify', { challengeId, response, label: 'x'.repeat(65) }],
    ['POST', '/passkeys/combined/authentication/verify', { challengeId, response: { id: 'synthetic' } }],
    ['POST', '/passkeys/combined/authentication/verify', { challengeId, response, userId: user.id }],
    ['PATCH', '/vault/unlock-passkeys/invalid', { label: 'Name' }],
    ['PATCH', `/vault/unlock-passkeys/${credentialId}`, { label: 42 }],
  ])('rejects invalid input for %s %s before delegating', async (method, path, body) => {
    const fixture = routerFixture();
    const result = await fixture.dispatch(method, path, body, { user });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: 'request_invalid' });
    for (const operation of Object.values(fixture.passkeys)) {
      expect(operation).not.toHaveBeenCalled();
    }
    expect(fixture.logIn).not.toHaveBeenCalled();
  });

  it('enforces CSRF before delegating a mutation', async () => {
    const fixture = routerFixture();
    const result = await fixture.dispatch(
      'POST',
      '/passkeys/combined/registration/options',
      {},
      { origin: 'https://other.example.test' },
    );

    expect(result.status).toBe(403);
    expect(result.body).toEqual({ error: 'csrf_invalid' });
    expect(fixture.passkeys.registrationOptions).not.toHaveBeenCalled();
  });

  it.each(['GET', 'PATCH', 'DELETE'])('requires authentication for %s credential operations', async (method) => {
    const fixture = routerFixture();
    const path = method === 'GET' ? '/vault/unlock-passkeys' : `/vault/unlock-passkeys/${credentialId}`;
    const result = await fixture.dispatch(method, path, method === 'PATCH' ? { label: 'Name' } : undefined);

    expect(result.status).toBe(401);
    expect(fixture.passkeys.list).not.toHaveBeenCalled();
    expect(fixture.passkeys.rename).not.toHaveBeenCalled();
    expect(fixture.passkeys.revoke).not.toHaveBeenCalled();
  });

  it('delegates credential listing, rename and revocation using the authenticated owner', async () => {
    const fixture = routerFixture();
    const listed = await fixture.dispatch('GET', '/vault/unlock-passkeys', undefined, { user });
    const renamed = await fixture.dispatch(
      'PATCH',
      `/vault/unlock-passkeys/${credentialId}`,
      { label: '  Renamed  ' },
      { user },
    );
    const revoked = await fixture.dispatch('DELETE', `/vault/unlock-passkeys/${credentialId}`, undefined, { user });

    expect(listed.body).toEqual({ credentials: [listedCredential] });
    expect(fixture.passkeys.list).toHaveBeenCalledExactlyOnceWith(user);
    expect(fixture.passkeys.rename).toHaveBeenCalledExactlyOnceWith('synthetic-session', user, credentialId, 'Renamed');
    expect(fixture.passkeys.revoke).toHaveBeenCalledExactlyOnceWith(
      'synthetic-session',
      user,
      credentialId,
      {
        origin: 'http://localhost',
        proof: undefined,
      },
      false,
    );
    expect(renamed.status).toBe(204);
    expect(revoked.status).toBe(204);
  });

  it('returns Vault setup credential IDs for the authenticated owner', async () => {
    const fixture = routerFixture();
    const result = await fixture.dispatch('GET', '/passkeys/vault-credentials', undefined, { user });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ credentialIds: [response.id] });
    expect(fixture.passkeys.vaultCredentialIds).toHaveBeenCalledExactlyOnceWith(user);
    expect(fixture.passkeys.list).not.toHaveBeenCalled();
  });

  it('rejects switching the authenticated subject during a passkey reauthentication', async () => {
    const fixture = routerFixture();
    const result = await fixture.dispatch(
      'POST',
      '/passkeys/combined/authentication/verify',
      { challengeId, response },
      { user: { ...user, id: '44444444-4444-4444-8444-444444444444' } },
    );

    expect(result.status).toBe(403);
    expect(fixture.logIn).not.toHaveBeenCalled();
  });

  it('revokes the session and clears its cookie on logout', async () => {
    const fixture = routerFixture();
    const result = await fixture.dispatch('POST', '/logout', {});

    expect(fixture.destroy).toHaveBeenCalledOnce();
    expect(result.status).toBe(204);
    expect(String(result.headers['set-cookie'])).toContain('visomi.sid=;');
  });

  it.each([
    [new HttpError(409, 'last_credential'), 409, 'last_credential'],
    [new Error('SYNTHETIC_PRIVATE_SQL_PARAMETERS'), 503, 'authentication_unavailable'],
  ])('sanitizes rejected authentication without establishing a session', async (error, status, code) => {
    const fixture = routerFixture();

    fixture.passkeys.authenticate.mockRejectedValueOnce(error);
    const result = await fixture.dispatch('POST', '/passkeys/combined/authentication/verify', {
      challengeId,
      response,
    });

    expect(result.status).toBe(status);
    expect(result.body).toEqual({ error: code });
    expect(fixture.logIn).not.toHaveBeenCalled();
    expect(fixture.save).not.toHaveBeenCalled();
  });

  it.each(['login', 'save', 'logout'] as const)(
    'reports failed %s session persistence without a success response',
    async (operation) => {
      const fixture = routerFixture();
      const error = new Error('SYNTHETIC_PRIVATE_SESSION');

      if (operation === 'login') {
        fixture.logIn.mockImplementation((_user, callback) => callback(error));
      } else if (operation === 'save') {
        fixture.save.mockImplementation((callback) => callback(error));
      } else if (operation === 'logout') {
        fixture.destroy.mockImplementation((callback) => callback(error));
      }

      const path = operation === 'logout' ? '/logout' : '/passkeys/combined/authentication/verify';
      const input = operation === 'logout' ? {} : { challengeId, response };
      const result = await fixture.dispatch('POST', path, input);

      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'session_unavailable' });
      expect(result.headers['set-cookie']).toBeUndefined();
    },
  );

  it.each([
    ['{', 400],
    [JSON.stringify({ oversized: 'x'.repeat(33000) }), 413],
  ] as const)('returns a controlled response for rejected JSON', async (raw, status) => {
    const fixture = routerFixture();
    const result = await fixture.dispatch('POST', '/passkeys/combined/registration/options', undefined, { raw });

    expect(result.status).toBe(status);
    expect(result.body).toEqual({ error: 'request_invalid' });
    expect(fixture.passkeys.registrationOptions).not.toHaveBeenCalled();
  });
});

describe('combined passkey routes', () => {
  const origin = 'https://vault.example.test';
  const authOrigin = 'https://auth.example.test';
  const path = '/passkeys/combined';

  const routes = () =>
    routerFixture(
      authConfig({
        origin,
        secret: 'synthetic-session-secret-with-32-bytes',
      }),
    );

  it('accepts allowlisted WebAuthn fields on vault and checks identity when establishing a session', async () => {
    const fixture = routes();
    const fields = { id: 'AQ', rawId: 'AQ', type: 'public-key' };
    const combinedRegistration = { ...fields, response: { clientDataJSON: 'Ag', attestationObject: 'Aw' } };
    const assertion = { ...fields, response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA' } };
    const verify = `${path}/authentication/verify`;

    await expect(
      fixture.dispatch('POST', `${path}/registration/verify`, { challengeId, response: combinedRegistration }),
    ).resolves.toMatchObject({ status: 201 });

    await expect(
      fixture.dispatch('POST', verify, { challengeId, response: assertion }, { origin: authOrigin }),
    ).resolves.toMatchObject({ status: 403 });

    await expect(
      fixture.dispatch(
        'POST',
        verify,
        { challengeId, response: assertion },
        { headers: { host: 'invalid.example.test' } },
      ),
    ).resolves.toMatchObject({ status: 403 });

    await expect(
      fixture.dispatch('POST', verify, { challengeId, response: { ...assertion, clientExtensionResults: {} } }),
    ).resolves.toMatchObject({ status: 400 });

    await expect(
      fixture.dispatch('POST', verify, { challengeId, response: assertion }, { user: { ...user, id: 'other-user' } }),
    ).resolves.toMatchObject({ status: 403 });

    await expect(fixture.dispatch('POST', verify, { challengeId, response: assertion })).resolves.toMatchObject({
      status: 200,
    });
  });

  it('uses a pending email flow on vault without sending another code', async () => {
    const fixture = routes();
    const pending = { flowId: challengeId, expiresAt: new Date() };
    const session = { user: { ...user, level: 'unverified', emailVerified: false } } as const;

    fixture.email.resumeCombinedVerification.mockResolvedValueOnce(pending);

    const result = await fixture.dispatch('POST', '/email/request', {}, session);

    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ flowId: challengeId });
    expect(fixture.email.emailStart).not.toHaveBeenCalled();

    fixture.email.resumeCombinedVerification.mockResolvedValueOnce(undefined);

    const newFlow = await fixture.dispatch('POST', '/email/request', {}, session);

    expect(newFlow.status).toBe(202);
    expect(fixture.email.emailStart).toHaveBeenCalledTimes(1);
  });

  it('starts signup and rejects the retired preview field', async () => {
    const fixture = routes();
    const options = `${path}/registration/options`;

    await expect(fixture.dispatch('POST', options, { email: user.email, preview: true })).resolves.toMatchObject({
      status: 400,
      body: { error: 'request_invalid' },
    });

    await expect(fixture.dispatch('POST', options, { email: user.email })).resolves.toMatchObject({ status: 200 });

    expect(fixture.passkeys.registrationOptions).toHaveBeenCalledExactlyOnceWith(
      'synthetic-session',
      undefined,
      user.email,
    );
  });
});
