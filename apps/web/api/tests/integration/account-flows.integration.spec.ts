import { randomUUID } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { eq, sql } from 'drizzle-orm';
import { generate } from 'otplib';
import { describe, expect, it } from 'vitest';

import { emailContracts } from '../../src/auth/email/contract';
import { methodsContracts } from '../../src/auth/methods/contract';
import { passwordContracts } from '../../src/auth/password/contract';

import { authenticationFixture, password } from './support/auth';

const f = authenticationFixture();

describe('account access through HTTP and PostgreSQL', () => {
  it('creates a restricted signup, verifies email, rotates the session and rejects replay', async () => {
    const browser = await f.client();
    const email = `${randomUUID()}@example.test`;
    const before = browser.cookie;
    const created = await browser.call('POST', '/password/sign-up', { email, password });

    expect(created.status).toBe(201);
    expect(
      passwordContracts.signUp.responses[201].content['application/json'].schema.safeParse(created.data).success,
    ).toBe(true);
    expect(created.data).toMatchObject({ authenticated: true, access: 'unverified', nextStep: 'verify_email' });
    expect(browser.cookie).not.toBe(before);
    const result1 = await browser.call('GET', '/methods');

    expect(result1.status).toBe(403);
    const code = f.lastCode(email);
    const result2 = await browser.call('POST', '/email/verify', {
      flowId: created.data.flowId,
      code: code === '000000' ? '000001' : '000000',
    });

    expect(result2.status).toBe(400);
    const verified = await browser.call('POST', '/email/verify', { flowId: created.data.flowId, code });

    expect(
      emailContracts.verifyEmail.responses[200].content['application/json'].schema.safeParse(verified.data).success,
    ).toBe(true);
    expect(verified.data).toMatchObject({ access: 'full', user: { emailVerified: true, email } });
    const result3 = await browser.call('POST', '/email/verify', { flowId: created.data.flowId, code });

    expect(result3.status).toBe(400);
    const methods = await browser.call('GET', '/methods');

    expect(
      methodsContracts.getMethods.responses[200].content['application/json'].schema.safeParse(methods.data).success,
    ).toBe(true);
    expect(methods.data).toEqual({
      password: true,
      google: [],
      passkeys: [],
      totp: false,
      replacementProofs: { email: true, totp: false },
    });
    const result4 = await browser.call('POST', '/password/remove', {});

    expect(result4.status).toBe(409);
  });

  it('requires password and a session-bound email factor, and burns concurrent attempts atomically', async () => {
    const { email, userId } = await f.signup();
    const browser = await f.client();
    const result5 = await browser.call('POST', '/password/sign-in', { email, password: 'incorrect' });

    expect(result5.status).toBe(401);
    const login = await browser.call('POST', '/password/sign-in', { email, password });

    expect(login.status).toBe(202);
    expect(
      passwordContracts.signIn.responses[202].content['application/json'].schema.safeParse(login.data).success,
    ).toBe(true);
    const result6 = await browser.call('GET', '/methods');

    expect(result6.status).toBe(401);
    const code = f.lastCode(email);
    const other = await f.client();
    const result7 = await other.call('POST', '/password/verify', {
      flowId: login.data.flowId,
      factor: { kind: 'email', code },
    });

    expect(result7.status).toBe(400);
    const success = await browser.call('POST', '/password/verify', {
      flowId: login.data.flowId,
      factor: { kind: 'email', code },
    });

    expect(success.data).toMatchObject({ access: 'full', user: { id: userId }, method: 'password' });
    const stored = await f.db.select().from(authSchema.users).where(eq(authSchema.users.id, userId));

    expect(stored[0].passwordHash).toMatch(/^\$argon2id\$/);
    const result8 = await browser.call('POST', '/logout', {});

    expect(result8.status).toBe(204);

    await browser.call('GET', '/session');

    const pending = await browser.call('POST', '/password/sign-in', { email, password });
    const attempts = await Promise.all(
      Array.from({ length: 8 }, () =>
        browser.call('POST', '/password/verify', {
          flowId: pending.data.flowId,
          factor: { kind: 'email', code: 'invalid' },
        }),
      ),
    );

    expect(attempts.every((attempt) => attempt.status === 400)).toBe(true);
    const [flow] = await f.db.select().from(authSchema.flows).where(eq(authSchema.flows.id, pending.data.flowId));

    expect(flow.attempts).toBe(5);
  });

  it('enforces TOTP, rejects email bypass and reuse, and consumes backups only once', async () => {
    const { browser, email } = await f.signup();
    const setupProof = await f.prove(browser, { action: 'setup-totp' }, email);

    const setup = await browser.call('POST', '/totp/setup', {
      proof: setupProof,
    });

    expect(setup.status).toBe(201);
    const code = await generate({ secret: setup.data.secret });
    const confirmed = await browser.call('POST', '/totp/confirm', { enrollmentId: setup.data.enrollmentId, code });

    expect(confirmed.status).toBe(200);
    expect(confirmed.data.recoveryCodes).toHaveLength(10);
    const loginBrowser = await f.client();
    const login = await loginBrowser.call('POST', '/password/sign-in', { email, password });

    expect(login.data.factor).toBe('totp');
    const result9 = await loginBrowser.call('POST', '/password/verify', {
      flowId: login.data.flowId,
      factor: { kind: 'email', code },
    });

    expect(result9.status).toBe(400);
    const result10 = await loginBrowser.call('POST', '/password/verify', {
      flowId: login.data.flowId,
      factor: { kind: 'totp', code },
    });

    expect(result10.status).toBe(400);
    const backup = confirmed.data.recoveryCodes[0];
    const result = await loginBrowser.call('POST', '/password/verify', {
      flowId: login.data.flowId,
      factor: { kind: 'recovery_code', code: backup },
    });

    expect(result.status).toBe(200);
    const another = await f.client();
    const again = await another.call('POST', '/password/sign-in', { email, password });
    const result11 = await another.call('POST', '/password/verify', {
      flowId: again.data.flowId,
      factor: { kind: 'recovery_code', code: backup },
    });

    expect(result11.status).toBe(400);
    const recovery = await another.call('POST', '/recovery/request', { email });
    const result12 = await another.call('POST', '/recovery/verify', {
      flowId: recovery.data.flowId,
      code: f.lastCode(email),
    });

    expect(result12.status).toBe(400);
    const verified = await another.call('POST', '/recovery/verify', {
      flowId: recovery.data.flowId,
      code: f.lastCode(email),
      factor: { kind: 'recovery_code', code: confirmed.data.recoveryCodes[1] },
    });

    expect(verified.data.access).toBe('recovery');
    const result13 = await another.call('GET', '/methods');

    expect(result13.status).toBe(403);
  });

  it('recovers only after proving the replacement password and invalidates previous sessions', async () => {
    const { browser: old, email } = await f.signup();
    const browser = await f.client();
    const pending = await browser.call('POST', '/recovery/request', { email });
    const recovered = await browser.call('POST', '/recovery/verify', {
      flowId: pending.data.flowId,
      code: f.lastCode(email),
    });

    expect(recovered.data.access).toBe('recovery');
    const replacement = 'Another synthetic password!';
    const staged = await browser.call('POST', '/recovery/password', { password: replacement });

    expect(staged.status).toBe(202);
    const complete = await browser.call('POST', '/recovery/password/complete', {
      flowId: staged.data.flowId,
      password: replacement,
      factor: { kind: 'email', code: f.lastCode(email) },
    });

    expect(complete.status).toBe(200);
    expect(complete.data.access).toBe('full');
    const result14 = await old.call('GET', '/session');

    expect(result14.data.authenticated).toBe(false);
  });

  it('approves a new browser without giving full access, then proves its replacement password', async () => {
    const { browser: owner, email, userId } = await f.signup();
    const browser = await f.client();
    const request = await browser.call('POST', '/device-approval/request', { email });

    expect(request.status).toBe(201);
    const { requestId, userCode } = request.data;
    const result15 = await owner.call('POST', '/device-approval/review', { requestId });

    expect(result15.status).toBe(200);
    const actionProof = await f.prove(
      owner,
      { action: 'approve-device', target: { requestId, kind: 'browser' } },
      email,
    );

    const result16 = await owner.call('POST', '/device-approval/approve', {
      requestId,
      userCode,
      proof: actionProof,
    });

    expect(result16.status).toBe(204);
    const result17 = await browser.call('POST', '/device-approval/status', { requestId });

    expect(result17.data.status).toBe('approved');
    const consumed = await browser.call('POST', '/device-approval/consume', { requestId, userCode });

    expect(consumed.data.access).toBe('enrollment');
    const replacement = 'Synthetic approved password 42!';
    const staged = await browser.call('POST', '/recovery/password', { password: replacement });

    expect(staged.status).toBe(202);
    const outsider = await f.client();
    const proof = {
      flowId: staged.data.flowId,
      password: replacement,
      factor: { kind: 'email', code: f.lastCode(email) },
    };

    await expect(outsider.call('POST', '/recovery/password/complete', proof)).resolves.toMatchObject({ status: 401 });

    const verified = await browser.call('POST', '/recovery/password/complete', proof);

    expect(verified.data.user.id).toBe(userId);
    expect(verified.status).toBe(200);
    expect(verified.data.access).toBe('full');
    const result18 = await owner.call('GET', '/session');

    expect(result18.data.authenticated).toBe(false);
  });

  it('requires action proof for browser approval, confines the runtime session, and revokes it by its public handle', async () => {
    const { browser: owner, email, userId } = await f.signup();
    const agent = await f.client();
    const approval = await agent.call('POST', '/device-approval/request', { email, kind: 'local-agent' });
    const { requestId, userCode } = approval.data;
    const proof = { requestId, userCode };

    expect(approval.status).toBe(201);
    const review = await owner.call('POST', '/device-approval/review', { requestId });

    expect(review.data).toMatchObject({ kind: 'local-agent', status: 'pending' });
    const unverified = await agent.call('POST', '/device-approval/approve', proof);

    expect(unverified.status).toBe(401);

    const setAuthenticationTime = (authenticatedAt: number) =>
      f.db.execute(sql`UPDATE auth_sessions
        SET sess = jsonb_set(sess, '{passport,user,authenticatedAt}', to_jsonb(${authenticatedAt}::bigint))
        WHERE sess->'passport'->'user'->>'id' = ${userId}`);

    await setAuthenticationTime(Date.now() - f.runtime.config.freshMaxAge - 1000);

    const stale = await owner.call('POST', '/device-approval/approve', proof);

    expect(stale.status).toBe(400);
    expect(stale.data.error).toBe('change_proof_required');

    const approvedProof = await f.prove(
      owner,
      { action: 'approve-device', target: { requestId, kind: 'local-agent' } },
      email,
    );

    const approved = await owner.call('POST', '/device-approval/approve', {
      ...proof,
      proof: approvedProof,
    });

    expect(approved.status).toBe(204);

    const anonymousCookie = agent.cookie;
    const consumed = await agent.call('POST', '/device-approval/consume', proof);

    expect(consumed.status).toBe(200);
    expect(consumed.data).toMatchObject({ method: 'local-agent', access: 'full', user: { id: userId } });
    expect(agent.cookie).not.toBe(anonymousCookie);
    const agentSession = await agent.call('GET', '/session');

    expect(agentSession.data.method).toBe('local-agent');

    for (const [method, path] of [
      ['POST', '/password/change'],
      ['POST', '/passkeys/combined/registration/options'],
      ['GET', '/vault/unlock-passkeys'],
      ['POST', '/vault/unlock-passkeys/authentication/options'],
      ['POST', '/vault/unlock-passkeys/authentication/verify'],
      ['PATCH', `/vault/unlock-passkeys/${randomUUID()}`],
      ['DELETE', `/vault/unlock-passkeys/${randomUUID()}`],
      ['POST', '/totp/setup'],
      ['POST', '/recovery-codes/regenerate'],
      ['POST', '/email/change/request'],
      ['POST', '/google/start'],
      ['DELETE', `/google/${randomUUID()}`],
      ['POST', '/sessions/revoke-others'],
      ['DELETE', `/sessions/${'a'.repeat(64)}`],
      ['POST', '/device-approval/review'],
      ['POST', '/device-approval/approve'],
    ]) {
      const blocked = await agent.call(method, path, method === 'GET' ? undefined : {});

      expect(blocked.status).toBe(403);
      expect(blocked.data.error).toBe('permission_denied');
    }

    const vault = () => fetch(`${f.origin}/vault/workspaces`, { headers: { cookie: agent.cookie } });

    const authorizedVault = await vault();

    expect(authorizedVault.status).toBe(200);
    const vaultCredentials = await agent.call('GET', '/passkeys/vault-credentials');

    expect(vaultCredentials.status).toBe(200);
    const sessions = await owner.call('GET', '/sessions');
    const listed = sessions.data.sessions.find((entry: { method: string }) => entry.method === 'local-agent');

    expect(listed).toMatchObject({ current: false, createdAt: expect.any(String) });

    await expect(owner.call('DELETE', `/sessions/${listed.id}`)).resolves.toMatchObject({
      status: 401,
      data: { error: 'reauthentication_required' },
    });

    await setAuthenticationTime(Date.now());

    const revoked = await owner.call('DELETE', `/sessions/${listed.id}`);

    expect(revoked.status).toBe(204);
    const revokedVault = await vault();

    expect(revokedVault.status).toBe(401);
    const signedOut = await agent.call('GET', '/session');

    expect(signedOut.data.authenticated).toBe(false);
    const ownerSession = await owner.call('GET', '/session');

    expect(ownerSession.data.authenticated).toBe(true);
  });

  it('lets a local agent revoke its own session using logout', async () => {
    const { browser: owner, email } = await f.signup();
    const agent = await f.client();
    const { data } = await agent.call('POST', '/device-approval/request', { email, kind: 'local-agent' });
    const proof = { requestId: data.requestId, userCode: data.userCode };

    const approvedProof = await f.prove(
      owner,
      {
        action: 'approve-device',
        target: { requestId: data.requestId, kind: 'local-agent' },
      },
      email,
    );

    const approved = await owner.call('POST', '/device-approval/approve', {
      ...proof,
      proof: approvedProof,
    });

    expect(approved.status).toBe(204);
    const consumed = await agent.call('POST', '/device-approval/consume', proof);

    expect(consumed.data.method).toBe('local-agent');
    const credential = agent.cookie;

    const logout = await agent.call('POST', '/logout', {});

    expect(logout.status).toBe(204);
    const signedOut = await agent.call('GET', '/session', undefined, { cookie: credential });

    expect(signedOut.data.authenticated).toBe(false);
    const sessions = await owner.call('GET', '/sessions');

    expect(sessions.data.sessions).toHaveLength(1);
  });

  it('changes email and password, hides real SIDs and closes selected sessions', async () => {
    const { browser, email } = await f.signup();
    const nextEmail = `${randomUUID()}@example.test`;
    const changeProof = await f.prove(browser, { action: 'change-email', target: nextEmail }, email);

    const change = await browser.call('POST', '/email/change/request', {
      email: nextEmail,
      proof: changeProof,
    });

    expect(change.status).toBe(202);
    const updated = await browser.call('POST', '/email/change/verify', {
      flowId: change.data.flowId,
      code: f.lastCode(nextEmail),
    });

    expect(updated.data).toMatchObject({ user: { email: nextEmail }, notificationSent: true });
    expect(
      f.messages.some((message) => message.to === email && message.text.includes('El correo de tu cuenta de Nive')),
    ).toBe(true);
    const actionProof = await f.prove(browser, { action: 'change-password' }, nextEmail);

    const result19 = await browser.call(
      'POST',
      '/password/change',
      {
        password: 'New synthetic password 56!',
        proof: actionProof,
      },
      { 'x-auth-locale': 'en', 'accept-language': 'es-MX' },
    );

    expect(result19.status).toBe(200);
    expect(result19.data.notificationSent).toBe(true);
    expect(
      f.messages.some((message) => message.to === nextEmail && message.subject === 'Your password settings changed'),
    ).toBe(true);
    const listed = await browser.call('GET', '/sessions');

    expect(listed.data.sessions).toHaveLength(1);
    const handle = listed.data.sessions[0].id;

    expect(handle).toMatch(/^[a-f0-9]{64}$/);
    expect(browser.cookie).not.toContain(handle);
    const result20 = await browser.call('DELETE', `/sessions/${handle}`);

    expect(result20.status).toBe(204);
    const result21 = await browser.call('GET', '/session');

    expect(result21.data.authenticated).toBe(false);
  });
});
