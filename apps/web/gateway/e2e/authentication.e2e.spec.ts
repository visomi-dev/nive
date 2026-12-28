import { randomUUID } from 'node:crypto';

import { resolvePorts } from '@visomi-stack/dev-testing/ports';
import { authenticator, readMailCode } from '@visomi-stack/dev-testing';

import { expect, authTest as test } from './fixtures/http';

const port = resolvePorts().ports.e2eGateway;
const origin = `http://www.nive.localhost:${port}`;
const formerApp = `http://app.nive.localhost:${port}`;
const auth = (path: string) => `/api/auth${path}`;

test(
  'uses inherited sessions for valid passkey signup, logout and sign-in through /api',
  { tag: ['@gateway', '@session', '@passkeys'] },
  async ({ request }) => {
    const initial = await request.get('/api/auth/session');
    const anonymous = await initial.json();
    const before = await request.storageState();
    const headers = { origin, 'x-csrf-token': anonymous.csrfToken };
    const email = `${randomUUID()}@example.test`;
    const begin = await request.post('/api/auth/passkeys/combined/registration/options', { headers, data: { email } });
    const pending = await begin.json();
    const device = authenticator();
    const registered = await request.post('/api/auth/passkeys/combined/registration/verify', {
      headers,
      data: {
        challengeId: pending.challengeId,
        response: device.register(pending.options.challenge, origin, 'www.nive.localhost'),
      },
    });
    let identity = await registered.json();
    const code = await readMailCode(email);
    const verified = await request.post('/api/auth/email/verify', {
      headers: { origin, 'x-csrf-token': identity.csrfToken },
      data: { flowId: identity.flowId, code },
    });

    expect(verified.status()).toBe(200);
    const result1 = await verified.json();

    identity = result1;
    const after = await request.storageState();

    expect(initial.status()).toBe(200);
    expect(anonymous.authenticated).toBe(false);
    expect(begin.status()).toBe(200);
    expect(registered.status()).toBe(201);
    const sessionCookie = after.cookies.find(({ name }) => name === 'visomi.sid');

    expect(sessionCookie?.value).not.toBe(before.cookies[0].value);
    expect(sessionCookie).toMatchObject({ domain: 'www.nive.localhost', httpOnly: true, sameSite: 'Lax', path: '/' });

    const session = await request.get('/api/auth/session');
    const active = await session.json();
    const protectedResponse = await request.get('/api/auth/passkeys/vault-credentials');

    expect(protectedResponse.status()).toBe(200);
    const logout = await request.post('/api/auth/logout', {
      headers: { origin, 'x-csrf-token': active.csrfToken },
      data: {},
    });

    expect(logout.status()).toBe(204);
    const revoked = await request.get('/api/auth/passkeys/vault-credentials', {
      headers: { cookie: `${sessionCookie?.name}=${sessionCookie?.value}` },
    });

    expect(revoked.status()).toBe(401);
    const nextSession = await request.get('/api/auth/session');
    const state = await nextSession.json();
    const loginHeaders = { origin, 'x-csrf-token': state.csrfToken };
    const options = await request.post('/api/auth/passkeys/combined/authentication/options', {
      headers: loginHeaders,
      data: {},
    });
    const challenge = await options.json();
    const login = await request.post('/api/auth/passkeys/combined/authentication/verify', {
      headers: loginHeaders,
      data: {
        challengeId: challenge.challengeId,
        response: device.authenticate(challenge.options.challenge, origin, 'www.nive.localhost', {
          userId: identity.user.id,
        }),
      },
    });
    const loggedIn = await login.json();

    expect(login.status()).toBe(200);
    expect(loggedIn).toMatchObject({ authenticated: true, user: { id: identity.user.id } });
  },
);

test(
  'serializes API authorization, CSRF and parser errors through the gateway handler',
  { tag: ['@gateway', '@api'] },
  async ({ request }) => {
    const denied = await request.get('/api/auth/passkeys/vault-credentials');
    const deniedBody = await denied.json();
    const session = await request.get('/api/auth/session');
    const state = await session.json();
    const forbidden = await request.post('/api/auth/passkeys/combined/registration/options', {
      headers: { origin, 'x-csrf-token': 'synthetic_invalid_csrf' },
      data: {},
    });
    const forbiddenBody = await forbidden.json();
    const malformed = await request.post('/api/auth/passkeys/combined/registration/options', {
      headers: { origin, 'x-csrf-token': state.csrfToken, 'content-type': 'application/json' },
      data: '{',
    });
    const malformedBody = await malformed.json();

    expect(denied.status()).toBe(401);
    expect(deniedBody).toEqual({ error: 'authentication_required' });
    expect(forbidden.status()).toBe(403);
    expect(forbiddenBody).toEqual({ error: 'csrf_invalid' });
    expect(malformed.status()).toBe(400);
    expect(malformedBody).toEqual({ error: 'request_invalid' });
  },
);

test(
  'verifies a password signup and requires its second factor through the compiled host',
  { tag: ['@gateway', '@pwd-auth', '@otp'] },
  async ({ request, telemetry: telemetryFiles }) => {
    const email = `${randomUUID()}@example.test`;
    const password = 'Synthetic e2e password 42!'; // ggignore
    const initial = await request.get(auth('/session'));
    const state = await initial.json();
    const signup = await request.post(auth('/password/sign-up'), {
      headers: { origin, 'x-csrf-token': state.csrfToken },
      data: { email, password },
    });
    const pending = await signup.json();

    expect(signup.status()).toBe(201);
    expect(pending.access).toBe('unverified');
    const unverified = await request.get(auth('/methods'));
    const denied = await request.get(`${formerApp}/api/auth/methods`);

    expect(unverified.status()).toBe(403);
    expect(denied.status()).toBe(404);
    const unverifiedBody = await unverified.json();

    expect(unverifiedBody).toEqual({ error: 'account_verification_required' });
    const signupCode = await readMailCode(email);
    const verification = await request.post(auth('/email/verify'), {
      headers: { origin, 'x-csrf-token': pending.csrfToken },
      data: { flowId: pending.flowId, code: signupCode },
    });
    const verified = await verification.json();

    expect(verification.status()).toBe(200);
    expect(verified.access).toBe('full');
    const logout = await request.post(auth('/logout'), {
      headers: { origin, 'x-csrf-token': verified.csrfToken },
      data: {},
    });

    expect(logout.status()).toBe(204);
    const next = await request.get(auth('/session'));
    const anonymous = await next.json();
    const headers = { origin, 'x-csrf-token': anonymous.csrfToken };
    const start = await request.post(auth('/password/sign-in'), { headers, data: { email, password } });
    const challenge = await start.json();

    expect(start.status()).toBe(202);
    const stillDenied = await request.get(auth('/methods'));

    expect(stillDenied.status()).toBe(401);
    const stillDeniedBody = await stillDenied.json();

    expect(stillDeniedBody).toEqual({ error: 'authentication_required' });
    const loginCode = await readMailCode(email);
    const login = await request.post(auth('/password/verify'), {
      headers,
      data: { flowId: challenge.flowId, factor: { kind: 'email', code: loginCode } },
    });
    const signedIn = await login.json();

    expect(login.status()).toBe(200);
    expect(signedIn).toMatchObject({ access: 'full', method: 'password', user: { id: verified.user.id } });
    const telemetry = await telemetryFiles.read();
    const exported = JSON.stringify(telemetry);

    for (const secret of [email, password, signupCode, loginCode, verified.user.id]) {
      expect(exported).not.toContain(secret);
    }
  },
);
