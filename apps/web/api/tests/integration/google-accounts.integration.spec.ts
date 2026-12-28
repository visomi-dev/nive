import { randomUUID } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { digest } from '../../src/auth/shared/secrets';

import { googleAuthenticationFixture } from './support/google';

const { fixture: f, login, passkeyAccount, signed } = googleAuthenticationFixture();

describe('Google identity verification', () => {
  it('explicitly links Google from a fresh verified passkey session without replacing the passkey', async () => {
    const email = `${randomUUID()}@gmail.com`;
    const account = await passkeyAccount(email);
    const startProof = await f.prove(
      account.browser,
      { action: 'link-google' },
      { device: account.device, userId: account.userId },
    );

    const start = await account.browser.call('POST', '/google/start', {
      intent: 'link',
      proof: startProof,
    });
    const linked = await account.browser.call('POST', '/google/complete', {
      flowId: start.data.flowId,
      idToken: signed(start.data.nonce, email, randomUUID()),
    });

    expect(linked.status).toBe(200);
    expect(linked.data.user.id).toBe(account.userId);
    const keys = await account.browser.call('GET', '/vault/unlock-passkeys');

    expect(keys.data.credentials).toEqual(account.credentials);
  });

  it('accepts proof to link an already-linked subject without creating another identity', async () => {
    const email = `${randomUUID()}@gmail.com`;
    const subject = randomUUID();
    const { browser, result } = await login(email, subject);
    const proof = await f.prove(browser, { action: 'link-google' }, email);
    const start = await browser.call('POST', '/google/start', { intent: 'link', proof });

    await expect(
      browser.call('POST', '/google/complete', {
        flowId: start.data.flowId,
        idToken: signed(start.data.nonce, email, subject),
      }),
    ).resolves.toMatchObject({ status: 200, data: { user: { id: result.data.user.id } } });

    const identities = await f.db
      .select()
      .from(authSchema.federatedIdentities)
      .where(eq(authSchema.federatedIdentities.subject, subject));

    expect(identities).toHaveLength(1);
  });

  it('keeps linked subject authority when Google changes the email', async () => {
    const subject = randomUUID();
    const first = await login(`${randomUUID()}@gmail.com`, subject);
    const next = await login(`${randomUUID()}@gmail.com`, subject);

    expect(next.result.status).toBe(200);
    expect(next.result.data.user.id).toBe(first.result.data.user.id);
    expect(next.result.data.user.email).toBe(first.result.data.user.email);
  });

  it('revokes credentials and sessions planted before email ownership was proven', async () => {
    const email = `${randomUUID()}@gmail.com`;
    const attacker = await f.client();
    const pending = await attacker.call('POST', '/password/sign-up', { email, password: 'Synthetic planted password' });
    const owner = await login(email, randomUUID());

    expect(owner.result.status).toBe(200);
    expect(owner.result.data.user.id).toBe(pending.data.user.id);
    const [user] = await f.db.select().from(authSchema.users).where(eq(authSchema.users.id, owner.result.data.user.id));

    expect(user.passwordHash).toBeNull();
    const result1 = await attacker.call('GET', '/session');

    expect(result1.data.authenticated).toBe(false);
  });

  it('requires SMTP verification for external email and burns tokens and verification codes', async () => {
    const email = `${randomUUID()}@example.test`;
    const { browser, result, start, token } = await login(email, randomUUID());

    expect(result.status).toBe(202);
    const result2 = await browser.call('GET', '/session');

    expect(result2.data.authenticated).toBe(false);
    const result3 = await browser.call('POST', '/google/complete', { flowId: start.data.flowId, idToken: token });

    expect(result3.status).toBe(400);
    const complete = await browser.call('POST', '/google/email/verify', {
      flowId: result.data.flowId,
      code: f.lastCode(email),
    });

    expect(complete.status).toBe(200);
    expect(complete.data.access).toBe('full');
    const result4 = await browser.call('POST', '/google/email/verify', {
      flowId: result.data.flowId,
      code: f.lastCode(email),
    });

    expect(result4.status).toBe(400);
  });

  it.each([
    { aud: 'another-client' },
    { iss: 'https://attacker.example.test' },
    { exp: 1 },
    { nonce: 'another-nonce' },
    { email_verified: false },
    { sub: '' },
  ])('rejects signed tokens with invalid claims %j', async (claims) => {
    const { result } = await login(`${randomUUID()}@gmail.com`, randomUUID(), claims);

    expect(result.status).toBe(401);
    expect(result.data).toEqual({ error: 'google_token_invalid' });
  });

  it('serializes concurrent unification without creating duplicate identities', async () => {
    const email = `${randomUUID()}@gmail.com`;
    const subject = randomUUID();
    const results = await Promise.all([login(email, subject), login(email, subject)]);

    expect(results.every((result) => result.result.status === 200)).toBe(true);
    expect(results[0].result.data.user.id).toBe(results[1].result.data.user.id);
    const identities = await f.db
      .select()
      .from(authSchema.federatedIdentities)
      .where(eq(authSchema.federatedIdentities.subject, subject));

    expect(identities).toHaveLength(1);
  });
});

it('links, reauthenticates, unlinks and explicitly relinks Google without transferring another identity', async () => {
  const owner = await f.signup();
  const subject = randomUUID();
  const email = `${randomUUID()}@gmail.com`;
  const linkProof = await f.prove(owner.browser, { action: 'link-google' }, owner.email);

  const link = await owner.browser.call('POST', '/google/start', {
    intent: 'link',
    proof: linkProof,
  });
  const linked = await owner.browser.call('POST', '/google/complete', {
    flowId: link.data.flowId,
    idToken: signed(link.data.nonce, email, subject),
  });

  expect(linked.status).toBe(200);
  const methods = await owner.browser.call('GET', '/methods');
  const identityId = methods.data.google[0].id;
  const reauth = await owner.browser.call('POST', '/google/start', { intent: 'reauth' });
  const refreshed = await owner.browser.call('POST', '/google/complete', {
    flowId: reauth.data.flowId,
    idToken: signed(reauth.data.nonce, email, subject),
  });

  expect(refreshed.status).toBe(200);
  const foreign = await f.signup();
  const attemptProof = await f.prove(foreign.browser, { action: 'link-google' }, foreign.email);

  const attempt = await foreign.browser.call('POST', '/google/start', {
    intent: 'link',
    proof: attemptProof,
  });
  const result1 = await foreign.browser.call('POST', '/google/complete', {
    flowId: attempt.data.flowId,
    idToken: signed(attempt.data.nonce, email, subject),
  });

  expect(result1.status).toBe(409);
  const result2 = await foreign.browser.call('DELETE', `/google/${identityId}`);

  expect(result2.status).toBe(404);
  const removedProof = await f.prove(owner.browser, { action: 'unlink-google', target: identityId }, owner.email);

  const removed = await owner.browser.call('DELETE', `/google/${identityId}`, {
    proof: removedProof,
  });

  expect(removed.status).toBe(204);
  const revoked = await login(email, subject);

  expect(revoked.result.status).toBe(409);
  const newLogin = await owner.browser.call('GET', '/session');

  expect(newLogin.data.authenticated).toBe(false);
  const passwordLogin = await owner.browser.call('POST', '/password/sign-in', {
    email: owner.email,
    password: 'Synthetic password 42!',
  });

  await owner.browser.call('POST', '/password/verify', {
    flowId: passwordLogin.data.flowId,
    factor: { kind: 'email', code: f.lastCode(owner.email) },
  });

  const relinkProof = await f.prove(owner.browser, { action: 'link-google' }, owner.email);

  const relink = await owner.browser.call('POST', '/google/start', {
    intent: 'link',
    proof: relinkProof,
  });
  const result3 = await owner.browser.call('POST', '/google/complete', {
    flowId: relink.data.flowId,
    idToken: signed(relink.data.nonce, email, subject),
  });

  expect(result3.status).toBe(200);
});

it('unlinks Google while retaining a password-authenticated session', async () => {
  const account = await f.signup();
  const subject = randomUUID();
  const beginProof = await f.prove(account.browser, { action: 'link-google' }, account.email);

  const begin = await account.browser.call('POST', '/google/start', {
    intent: 'link',
    proof: beginProof,
  });

  await account.browser.call('POST', '/google/complete', {
    flowId: begin.data.flowId,
    idToken: signed(begin.data.nonce, `${randomUUID()}@gmail.com`, subject),
  });

  const methods = await account.browser.call('GET', '/methods');
  const start = await account.browser.call('POST', '/reauth/password/start', { password: 'Synthetic password 42!' });

  await account.browser.call('POST', '/reauth/password/complete', {
    flowId: start.data.flowId,
    factor: { kind: 'email', code: f.lastCode(account.email) },
  });

  const proofTime = Date.now() - 240_000;

  await f.pool.query(
    "update auth_sessions set sess = jsonb_set(sess, '{passport,user,authenticatedAt}', to_jsonb($1::bigint)) where sess->>'csrf' = $2",
    [proofTime, account.browser.csrf],
  );

  const identityId = methods.data.google[0].id;
  const removedProof = await f.prove(account.browser, { action: 'unlink-google', target: identityId }, account.email);

  const removed = await account.browser.call('DELETE', `/google/${identityId}`, {
    proof: removedProof,
  });

  expect(removed.status).toBe(200);
  expect(removed.data.method).toBe('password');
  const stored = await f.pool.query(
    "select sess->'passport'->'user' as principal from auth_sessions where sess->>'csrf' = $1",
    [account.browser.csrf],
  );

  expect(stored.rows[0].principal).toMatchObject({ authenticatedAt: proofTime, secondFactor: 'email' });
});

it('can remove a password when Google remains and rejects password sign-in afterwards', async () => {
  const account = await f.signup(`${randomUUID()}@gmail.com`);
  const startProof = await f.prove(account.browser, { action: 'link-google' }, account.email);

  const start = await account.browser.call('POST', '/google/start', {
    intent: 'link',
    proof: startProof,
  });

  await account.browser.call('POST', '/google/complete', {
    flowId: start.data.flowId,
    idToken: signed(start.data.nonce, account.email, randomUUID()),
  });

  const reauth = await account.browser.call('POST', '/reauth/password/start', { password: 'Synthetic password 42!' });

  await account.browser.call('POST', '/reauth/password/complete', {
    flowId: reauth.data.flowId,
    factor: { kind: 'email', code: f.lastCode(account.email) },
  });

  const actionProof = await f.prove(account.browser, { action: 'remove-password' }, account.email);

  const result1 = await account.browser.call('POST', '/password/remove', {
    proof: actionProof,
  });

  expect(result1.status).toBe(204);
  const browser = await f.client();
  const result2 = await browser.call('POST', '/password/sign-in', {
    email: account.email,
    password: 'Synthetic password 42!',
  });

  expect(result2.status).toBe(401);
});

it.each([true, false])(
  'carries one Google link authorization through concurrent callbacks (direct=%s)',
  async (direct) => {
    const account = await f.signup();
    const { browser, email } = account;
    const linkProof = await f.prove(browser, { action: 'link-google' }, email);

    const link = await browser.call('POST', '/google/start', {
      intent: 'link',
      proof: linkProof,
    });
    const otherProof = await f.prove(browser, { action: 'change-password' }, email);
    const address = `${randomUUID()}@${direct ? 'gmail.com' : 'example.test'}`;
    const subject = randomUUID();
    const body = { flowId: link.data.flowId, idToken: signed(link.data.nonce, address, subject) };

    if (direct) {
      await f.forceRollback('insert', 'auth_federated_identities', () =>
        browser.call('POST', '/google/complete', body),
      );
    }

    const callbacks = await Promise.all([
      browser.call('POST', '/google/complete', body),
      browser.call('POST', '/google/complete', body),
    ]);
    const success = callbacks.find(({ status }) => status < 300);

    expect(success?.status).toBe(direct ? 200 : 202);
    expect([400, 401]).toContain(callbacks.find((result) => result !== success)?.status);

    if (!direct) {
      const [pending] = await f.db.select().from(authSchema.flows).where(eq(authSchema.flows.id, success!.data.flowId));

      expect(pending.expiresAt.toISOString()).toBe(link.data.expiresAt);
      const code = f.lastCode(address);
      const other = await f.signup();

      await expect(
        other.browser.call('POST', '/google/email/verify', { flowId: pending.id, code }),
      ).resolves.toMatchObject({
        status: 400,
      });

      await f.forceRollback('insert', 'auth_federated_identities', () =>
        browser.call('POST', '/google/email/verify', { flowId: pending.id, code }),
      );

      const results = await Promise.all([
        browser.call('POST', '/google/email/verify', { flowId: pending.id, code }),
        browser.call('POST', '/google/email/verify', { flowId: pending.id, code }),
      ]);

      expect(results.filter(({ status }) => status === 200)).toHaveLength(1);
      expect([400, 401]).toContain(results.find(({ status }) => status !== 200)?.status);
    }

    const stored = await f.db
      .select()
      .from(authSchema.federatedIdentities)
      .where(eq(authSchema.federatedIdentities.subject, subject));

    expect(stored).toEqual([expect.objectContaining({ userId: account.userId })]);

    await expect(browser.call('GET', '/session')).resolves.toMatchObject({
      data: { method: 'google', access: 'full' },
    });

    await expect(
      browser.call('POST', '/password/change', { password: 'Synthetic new password!', proof: otherProof }),
    ).resolves.toMatchObject({
      status: 400,
      data: { error: 'change_proof_required' },
    });
  },
);

it('rejects legacy Google provider and mailbox challenges without changing the account', async () => {
  const { browser, userId } = await f.signup();
  const { rows } = await f.pool.query(
    "select sid, (sess#>>'{passport,user,version}')::integer as version from auth_sessions where sess->>'csrf' = $1",
    [browser.csrf],
  );
  const sessionId = rows[0].sid;
  const nonce = randomUUID();
  const id = randomUUID();
  const mailboxId = randomUUID();
  const subject = randomUUID();
  const email = `${randomUUID()}@gmail.com`;
  const code = '123456';
  const binding = {
    sessionId,
    userId,
    authVersion: rows[0].version,
    purpose: 'google_link' as const,
    expiresAt: new Date(Date.now() + 60000),
  };

  await f.db.insert(authSchema.flows).values([
    { ...binding, id, data: { nonce } },
    {
      ...binding,
      id: mailboxId,
      email,
      codeHash: digest(f.runtime.config.secret, mailboxId, code),
      data: { subject, issuer: 'https://accounts.google.com', providerEmail: email },
    },
  ]);

  await expect(
    browser.call('POST', '/google/complete', { flowId: id, idToken: signed(nonce, email, subject) }),
  ).resolves.toMatchObject({
    status: 400,
    data: { error: 'change_proof_required' },
  });

  await expect(browser.call('POST', '/google/email/verify', { flowId: mailboxId, code })).resolves.toMatchObject({
    status: 400,
    data: { error: 'change_proof_required' },
  });

  await expect(browser.call('POST', '/challenges/resend', { flowId: mailboxId })).resolves.toMatchObject({
    status: 400,
    data: { error: 'change_proof_required' },
  });

  const identities = await f.db
    .select()
    .from(authSchema.federatedIdentities)
    .where(eq(authSchema.federatedIdentities.userId, userId));

  expect(identities).toHaveLength(0);
});
