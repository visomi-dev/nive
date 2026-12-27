import { randomUUID } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { authenticator } from '@visomi-stack/dev-testing';
import { eq } from 'drizzle-orm';
import { generate } from 'otplib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { changeIntent, type ChangeIntent } from '../../src/auth/change-proof/contract';
import { ChangeProof } from '../../src/auth/change-proof/service';
import { createAuthentication } from '../../src/auth/runtime';
import { authConfig } from '../../src/auth/shared/config';
import { Factors } from '../../src/auth/totp/service';
import { authService } from '../support/injection';

import {
  appOrigin,
  authOrigin,
  changeEmail,
  changeProofFixture,
  config,
  origin,
  verifier,
} from './support/change-proof';

const required = { code: 'change_proof_required' };
const password = changeIntent.parse({ action: 'add-password' });
const removeTotp = changeIntent.parse({ action: 'remove-totp' });
const { credentials, flows, sessions, totpEnrollments, users } = authSchema;
const fixture = changeProofFixture();
const { account, consume, emailProof, enroll, mail, passkeyAccount, post, session } = fixture;

beforeAll(fixture.setup, 120000);
afterAll(fixture.close, 120000);

it('binds normalized targets, rejects mismatched authority and consumes alongside the write', async () => {
  const browser = await account();
  const foreign = await account();
  const { ref, code } = await emailProof(browser);

  expect(changeEmail).toEqual({ action: 'change-email', target: 'new@example.test' });

  await expect(consume(browser, ref)).rejects.toMatchObject(required);

  await expect(fixture.proof.verify(browser, ref)).rejects.toMatchObject(required);

  const verified = await fixture.proof.verify(browser, { ...ref, code });

  expect(Date.parse(verified.expiresAt)).toBeLessThanOrEqual(Date.now() + 5 * 60_000);

  await expect(fixture.proof.verify(browser, ref)).resolves.toEqual(verified);

  await expect(fixture.proof.verify(browser, { ...ref, code })).rejects.toMatchObject(required);

  await expect(consume(foreign, ref)).rejects.toMatchObject(required);

  const sibling = await session(browser.current);

  await expect(consume({ ...browser, sid: sibling }, ref)).rejects.toMatchObject(required);

  await expect(consume({ ...browser, origin: authOrigin }, ref)).rejects.toMatchObject(required);

  await expect(consume(browser, { ...ref, verifier: verifier() })).rejects.toMatchObject(required);

  await expect(consume(browser, ref, password)).rejects.toMatchObject(required);

  await expect(consume(browser, ref, { action: 'change-email', target: 'other@example.test' })).rejects.toMatchObject(
    required,
  );

  await expect(consume({ ...browser, current: { ...browser.current, version: 2 } }, ref)).rejects.toMatchObject(
    required,
  );

  await expect(
    fixture.resource.db.transaction(async (tx) => {
      await fixture.proof.consume(tx, browser, changeEmail, ref);

      await tx.update(users).set({ email: 'uncommitted@example.test' }).where(eq(users.id, browser.user.id));

      throw new Error('synthetic rollback');
    }),
  ).rejects.toThrow('synthetic rollback');

  const [unchanged] = await fixture.resource.db.select().from(users).where(eq(users.id, browser.user.id));

  expect(unchanged.email).toBe(browser.user.email);
  const mutation = () =>
    fixture.resource.db.transaction(async (tx) => {
      await fixture.proof.consume(tx, browser, changeEmail, ref);

      await tx.update(users).set({ email: 'new@example.test' }).where(eq(users.id, browser.user.id));
    });
  const results = await Promise.allSettled([mutation(), mutation()]);

  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining(required) });
  const [updated] = await fixture.resource.db.select().from(users).where(eq(users.id, browser.user.id));

  expect(updated.email).toBe('new@example.test');

  await expect(consume(browser, ref)).rejects.toMatchObject(required);
});

it('survives wrong-code attempts, caps them at five and excludes generic resend', async () => {
  const browser = await account();
  const { ref, code } = await emailProof(browser);
  const wrong = code === '000000' ? '000001' : '000000';

  const auth = createAuthentication({ database: fixture.resource.db, pool: fixture.resource.pool, config });

  await expect(auth.flows.reserve(browser.sid, ref.operationId)).rejects.toMatchObject({ code: 'verification_failed' });

  const unscopedLock = fixture.resource.db.transaction((tx) => auth.flows.locked(tx, browser.sid, ref.operationId));

  await expect(unscopedLock).rejects.toMatchObject({ code: 'verification_failed' });

  await expect(auth.flows.resend(browser.sid, ref.operationId, 'en')).rejects.toMatchObject({
    code: 'verification_failed',
  });

  for (let attempt = 0; attempt < 5; attempt++) {
    await expect(fixture.proof.verify(browser, { ...ref, code: wrong })).rejects.toMatchObject({
      code: 'verification_failed',
    });
  }

  await expect(fixture.proof.verify(browser, { ...ref, code })).rejects.toMatchObject({ code: 'verification_failed' });

  const [row] = await fixture.resource.db.select().from(flows).where(eq(flows.id, ref.operationId));

  expect(row.attempts).toBe(5);
  expect(row.data.changeProof).toMatchObject({ target: 'new@example.test' });
  expect(JSON.stringify(row)).not.toContain(ref.verifier);
});

it('rejects cancelled, expired and reissued operations and rechecks current identity and mailbox', async () => {
  const browser = await account();
  const { ref, code } = await emailProof(browser);

  await fixture.proof.verify(browser, { ...ref, code });

  await fixture.proof.cancel(browser, ref);

  await expect(consume(browser, ref)).rejects.toMatchObject(required);

  const next = await emailProof(browser);

  await fixture.proof.verify(browser, { ...next.ref, code: next.code });

  await fixture.resource.db
    .update(flows)
    .set({ expiresAt: new Date(0) })
    .where(eq(flows.id, next.ref.operationId));

  await expect(consume(browser, next.ref)).rejects.toMatchObject(required);

  const pending = await emailProof(browser);
  const started = await fixture.proof.start(
    browser,
    { intent: changeEmail, method: 'email', verifier: pending.ref.verifier },
    'en',
  );

  await expect(fixture.proof.verify(browser, { ...pending.ref, code: pending.code })).rejects.toMatchObject(required);

  const latest = { ...pending.ref, operationId: started.operationId };
  const newCode = mail.code.mock.calls.at(-1)![2];

  await fixture.proof.verify(browser, { ...latest, code: newCode });

  await fixture.resource.db
    .update(users)
    .set({ emailVerifiedAt: new Date(Date.now() - 1000) })
    .where(eq(users.id, browser.user.id));

  await expect(consume(browser, latest)).rejects.toMatchObject(required);

  await fixture.resource.db.update(users).set({ authVersion: 2 }).where(eq(users.id, browser.user.id));

  await expect(consume(browser, latest)).rejects.toMatchObject(required);
});

it('enforces eligibility for sole-passkey, password, Google and established or newly enrolled TOTP', async () => {
  const sole = await passkeyAccount();
  const passwordBrowser = await account();
  const googleBrowser = await account('google');

  function start(browser: typeof passwordBrowser, method: 'email' | 'totp' | 'passkey', intent = changeEmail) {
    return fixture.proof.start(browser, { intent, method, verifier: verifier() }, 'en');
  }

  const enrollmentSid = await session();

  await enroll(sole.user, enrollmentSid, 48);

  await expect(start(sole, 'email', removeTotp)).rejects.toMatchObject(required);

  await expect(start(sole, 'totp')).rejects.toMatchObject(required);

  await expect(start(passwordBrowser, 'passkey')).rejects.toMatchObject(required);

  await expect(start(passwordBrowser, 'totp')).rejects.toMatchObject(required);

  const totp = await enroll(passwordBrowser.user, enrollmentSid, 1);

  await expect(start(passwordBrowser, 'totp')).rejects.toMatchObject(required);

  await expect(start(passwordBrowser, 'email')).rejects.toMatchObject(required);

  await expect(start(googleBrowser, 'email')).resolves.toHaveProperty('operationId');

  const googleTotp = await enroll(googleBrowser.user, enrollmentSid, 48);

  await expect(start(googleBrowser, 'email')).resolves.toHaveProperty('operationId');

  await expect(start(googleBrowser, 'email', { action: 'regenerate-recovery-codes' })).rejects.toMatchObject(required);

  const secret = verifier();
  const { operationId } = await fixture.proof.start(
    googleBrowser,
    { intent: changeEmail, method: 'totp', verifier: secret },
    'en',
  );
  const code = await generate({ secret: googleTotp.secret });

  await fixture.proof.verify(googleBrowser, { operationId, verifier: secret, code });

  await fixture.resource.db
    .update(totpEnrollments)
    .set({ status: 'revoked' })
    .where(eq(totpEnrollments.id, googleTotp.id));

  await expect(consume(googleBrowser, { operationId, verifier: secret })).rejects.toMatchObject(required);

  await fixture.resource.db
    .update(totpEnrollments)
    .set({
      activatedAt: new Date(Date.now() - 48 * 3600000),
      sessionId: passwordBrowser.sid,
    })
    .where(eq(totpEnrollments.id, totp.id));

  await expect(start(passwordBrowser, 'totp')).rejects.toMatchObject(required);

  await expect(start(passwordBrowser, 'totp')).rejects.toMatchObject({ code: 'rate_limited' });

  const repair = await account();
  const enrolled = await enroll(repair.user, enrollmentSid, 48);
  const rotated = await session(repair.current, enrolled.id);

  await expect(start({ ...repair, sid: rotated }, 'totp')).rejects.toMatchObject(required);

  await expect(start(googleBrowser, 'totp')).rejects.toMatchObject(required);
});

it('allows mailbox proof for authenticator repair on password accounts and rechecks the stored principal', async () => {
  const browser = await account();
  const enrollmentSid = await session();

  await enroll(browser.user, enrollmentSid, 48);

  const { ref, code } = await emailProof(browser, removeTotp);

  await fixture.proof.verify(browser, { ...ref, code });

  await fixture.resource.db.update(sessions).set({ sess: {} }).where(eq(sessions.sid, browser.sid));

  await expect(consume(browser, ref, removeTotp)).rejects.toMatchObject(required);
});

it('keeps normal passkey sign-in and requires the Vault return fragment to finish cross-host proof', async () => {
  const browser = await passkeyAccount();
  const sid = await session();
  const secret = verifier();
  const started = await fixture.proof.start(browser, { intent: password, method: 'passkey', verifier: secret }, 'en');
  const url = new URL(started.launchUrl!);
  const launch = { launchRef: url.hash.slice(1) };
  const ref = { operationId: started.operationId, verifier: secret };

  expect(url.origin + url.pathname).toBe(`${origin}/en/vault/change-proof`);
  expect(url.search).toBe('');
  expect(url.hash).not.toContain(secret);

  const foreign = await account();

  await expect(fixture.proof.launch(foreign.sid, launch)).rejects.toMatchObject({ status: 403 });

  const restricted = { ...browser.current, level: 'passkey-recovery' as const };
  const restrictedSid = await session(restricted);
  const agent = { ...browser.current, method: 'local-agent' as const };
  const agentSid = await session(agent);

  await expect(fixture.proof.launch(restrictedSid, launch)).rejects.toMatchObject({ status: 403 });

  await expect(fixture.proof.launch(agentSid, launch)).rejects.toMatchObject({ status: 403 });

  await expect(
    fixture.proof.start(
      { ...browser, current: restricted },
      { intent: password, method: 'passkey', verifier: secret },
      'en',
    ),
  ).rejects.toMatchObject({ status: 403 });

  await expect(
    fixture.proof.start(
      { ...browser, current: agent },
      { intent: password, method: 'passkey', verifier: secret },
      'en',
    ),
  ).rejects.toMatchObject({ status: 403 });

  const crossOrigin = await post(sid, origin, 'vault/launch', launch, appOrigin);

  expect(crossOrigin.status).toBe(403);
  const wrongHost = await post(sid, appOrigin, 'vault/launch', launch);

  expect(wrongHost.status).toBe(403);
  const launched = await post(sid, origin, 'vault/launch', launch);

  expect(launched.status).toBe(200);
  expect(launched.json()).toMatchObject({
    action: 'add-password',
    returnTo: `${appOrigin}/en/security/password`,
  });

  const options = await fixture.proof.options(sid, launch);
  const login = await fixture.passkeys.authenticationOptions(sid);

  expect(options.options.extensions).toBeUndefined();
  expect(options.options.allowCredentials).toEqual([{ type: 'public-key', id: browser.device.id }]);

  await expect(fixture.proof.options(sid, launch)).rejects.toMatchObject(required);

  const alternateSid = await session();

  await expect(fixture.proof.options(alternateSid, { operationId: started.operationId })).rejects.toMatchObject(
    required,
  );

  const loginResponse = browser.device.authenticate(login.options.challenge, origin, config.vaultRpId, {
    userId: browser.user.id,
  });

  await expect(fixture.passkeys.authenticate(sid, login.challengeId, loginResponse)).resolves.toMatchObject({
    id: browser.user.id,
  });

  const assertion = browser.device.authenticate(options.options.challenge, origin, config.vaultRpId, {
    userId: browser.user.id,
  });
  const input = { operationId: started.operationId, challengeId: options.challengeId, response: assertion };
  const rejectsPrf = await post(sid, origin, 'vault/verify', {
    ...input,
    response: { ...assertion, clientExtensionResults: { prf: {} } },
  });

  expect(rejectsPrf.status).toBe(400);
  const verified = await post(sid, origin, 'vault/verify', input);

  expect(verified.status).toBe(200);
  expect(verified.headers.get('set-cookie')).toBeNull();
  const result = verified.json() as { returnTo: string; expiresAt: string };
  const returned = new URL(result.returnTo);
  const completion = returned.hash.slice(1);

  expect(Object.keys(result).sort()).toEqual(['expiresAt', 'returnTo']);
  expect(returned.origin + returned.pathname).toBe(`${appOrigin}/en/security/password`);
  expect(returned.search).toBe('');
  expect(completion).toMatch(/^[A-Za-z0-9_-]{43}$/);
  const relayed = await post(browser.sid, appOrigin, 'verify', ref);

  expect(relayed.status).toBe(400);

  await expect(consume(browser, ref, password)).rejects.toMatchObject(required);

  await expect(fixture.proof.assertion(sid, input)).rejects.toMatchObject(required);

  const ambiguous = await post(browser.sid, appOrigin, 'verify', { ...ref, code: '123456', completion });

  expect(ambiguous.status).toBe(400);
  const completed = await post(browser.sid, appOrigin, 'verify', { ...ref, completion });

  expect(completed.status).toBe(200);

  const resumed = await post(browser.sid, appOrigin, 'verify', ref);

  expect(resumed.status).toBe(200);
  expect(resumed.json()).toHaveProperty('expiresAt');

  await consume(browser, ref, password);

  const [unchanged] = await fixture.resource.db.select().from(sessions).where(eq(sessions.sid, browser.sid));

  expect(unchanged.sess).toMatchObject({ passport: { user: { authenticatedAt: browser.current.authenticatedAt } } });
});

it('rejects wrong RP, embedded ceremonies, stale keys and dead source sessions', async () => {
  const browser = await passkeyAccount();
  const sid = await session(browser.current);
  const started = await fixture.proof.start(
    browser,
    { intent: password, method: 'passkey', verifier: verifier() },
    'es',
  );
  const launchRef = new URL(started.launchUrl!).hash.slice(1);
  const options = await fixture.proof.options(sid, { launchRef });
  const operationId = started.operationId;
  const response = browser.device.authenticate(options.options.challenge, origin, 'other.example.test');

  await expect(
    fixture.proof.assertion(sid, { operationId, challengeId: options.challengeId, response }),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  await expect(
    fixture.proof.assertion(sid, { operationId, challengeId: options.challengeId, response }),
  ).rejects.toMatchObject({ code: 'challenge_invalid' });

  const next = await fixture.proof.options(sid, { operationId });
  const nested = browser.device.authenticate(next.options.challenge, origin, config.vaultRpId);
  const client = JSON.parse(Buffer.from(nested.response.clientDataJSON, 'base64url').toString());

  nested.response.clientDataJSON = Buffer.from(JSON.stringify({ ...client, crossOrigin: true })).toString('base64url');

  await expect(
    fixture.proof.assertion(sid, { operationId, challengeId: next.challengeId, response: nested }),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  await fixture.resource.db
    .update(credentials)
    .set({ rpId: 'other.example.test' })
    .where(eq(credentials.id, browser.current.credentialId));

  await expect(fixture.proof.options(sid, { operationId })).rejects.toMatchObject(required);

  await fixture.resource.db
    .update(credentials)
    .set({ rpId: config.vaultRpId })
    .where(eq(credentials.id, browser.current.credentialId));

  await fixture.resource.db
    .update(sessions)
    .set({ revokedAt: new Date(), expire: new Date(0), sess: {} })
    .where(eq(sessions.sid, browser.sid));

  await expect(fixture.proof.options(sid, { operationId })).rejects.toMatchObject({ code: 'session_expired' });
});

it('keeps local Vault proof on its own session and routes Google linking back to Auth', async () => {
  const browser = await passkeyAccount();
  const secret = verifier();
  const intent = { action: 'remove-passkey', target: browser.current.credentialId };
  const wrongHost = await post(browser.sid, appOrigin, 'start', { method: 'passkey', intent, verifier: secret });

  expect(wrongHost.status).toBe(403);
  const unknownHost = await post(
    browser.sid,
    'https://unknown.example.test',
    'start',
    {
      method: 'passkey',
      intent,
      verifier: secret,
    },
    origin,
  );

  expect(unknownHost.status).toBe(403);

  const response = await post(browser.sid, origin, 'start', { method: 'passkey', intent, verifier: secret });

  expect(response.status).toBe(200);
  const { operationId, launchRef } = response.json() as { operationId: string; launchRef: string };
  const alternateSid = await session(browser.current);

  await expect(fixture.proof.options(alternateSid, { launchRef })).rejects.toMatchObject(required);

  const options = await post(browser.sid, origin, 'vault/options', { launchRef });

  expect(options.status).toBe(200);

  const ref = { operationId, verifier: secret };
  const pending = await post(browser.sid, origin, 'verify', { ...ref, code: '123456' });

  expect(pending.status).toBe(400);
  const cancelled = await post(browser.sid, origin, 'cancel', ref);

  expect(cancelled.json()).toEqual({ cancelled: true });
  const expired = await post(browser.sid, origin, 'verify', ref);

  expect(expired.status).toBe(400);

  const linking = await fixture.proof.start(
    { ...browser, origin: authOrigin },
    {
      method: 'passkey',
      intent: { action: 'link-google' },
      verifier: verifier(),
    },
    'es',
  );
  const vaultSid = await session();

  await expect(
    fixture.proof.launch(vaultSid, { launchRef: new URL(linking.launchUrl!).hash.slice(1) }),
  ).resolves.toMatchObject({ returnTo: `${authOrigin}/es/auth/google/link` });
});

it('caps passkey attempts and rejects an expired launch', async () => {
  const browser = await passkeyAccount();
  const sid = await session();
  const start = () => fixture.proof.start(browser, { intent: password, method: 'passkey', verifier: verifier() }, 'en');
  const expired = await start();
  const expiredRef = new URL(expired.launchUrl!).hash.slice(1);
  const [row] = await fixture.resource.db.select().from(flows).where(eq(flows.id, expired.operationId));
  const state = row.data.changeProof!;

  await fixture.resource.db
    .update(flows)
    .set({
      data: { changeProof: { ...state, launch: { ...state.launch!, expiresAt: 0 } } },
    })
    .where(eq(flows.id, expired.operationId));

  await expect(fixture.proof.launch(sid, { launchRef: expiredRef })).rejects.toMatchObject(required);

  const started = await start();
  const operationId = started.operationId;
  const launchRef = new URL(started.launchUrl!).hash.slice(1);

  await expect(fixture.proof.launch(sid, { launchRef: `${operationId}.${randomUUID()}` })).rejects.toMatchObject(
    required,
  );

  const initial = await fixture.proof.options(sid, { launchRef });

  const otherKey = authenticator();
  const alien = otherKey.authenticate(initial.options.challenge, origin, config.vaultRpId);

  await expect(
    fixture.proof.assertion(sid, { operationId, challengeId: initial.challengeId, response: alien }),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  for (let attempt = 1; attempt < 5; attempt++) {
    const pending = await fixture.proof.options(sid, { operationId });
    const response = browser.device.authenticate(pending.options.challenge, origin, config.vaultRpId, {
      verified: false,
    });

    await expect(
      fixture.proof.assertion(sid, { operationId, challengeId: pending.challengeId, response }),
    ).rejects.toMatchObject({ code: 'passkey_invalid' });
  }

  await expect(fixture.proof.options(sid, { operationId })).rejects.toMatchObject(required);

  const [capped] = await fixture.resource.db.select().from(flows).where(eq(flows.id, operationId));

  expect(capped.attempts).toBe(5);
});

it('binds device approval to its request kind and rejects mismatched flow rows', async () => {
  const browser = await account();
  const target = { requestId: randomUUID(), kind: 'browser' as const };
  const intent = { action: 'approve-device' as const, target };
  const { ref, code } = await emailProof(browser, intent);

  await fixture.proof.verify(browser, { ...ref, code });

  await expect(consume(browser, ref, { ...intent, target: { ...target, kind: 'local-agent' } })).rejects.toMatchObject(
    required,
  );

  const vaultSid = await session();

  await expect(fixture.proof.options(vaultSid, { operationId: randomUUID() })).rejects.toMatchObject(required);

  await expect(fixture.proof.options(vaultSid, { operationId: ref.operationId })).rejects.toMatchObject(required);

  await fixture.resource.db.update(flows).set({ authVersion: 2 }).where(eq(flows.id, ref.operationId));

  await expect(consume(browser, ref, intent)).rejects.toMatchObject(required);
});

it('permits single-origin use and fails closed for an invalid bridge return action', async () => {
  const browser = await passkeyAccount();
  const single = authConfig({ origin, secret: config.secret });
  const service = authService(ChangeProof, fixture.resource.db, single);
  const local = { ...browser, origin };
  const start = (intent: ChangeIntent) =>
    service.start(local, { intent, method: 'passkey', verifier: verifier() }, 'en');
  const linking = await start({ action: 'link-google' });
  const started = await start(password);
  const legacyAuth = authService(
    ChangeProof,
    fixture.resource.db,
    authConfig({ origin, mainOrigin: authOrigin, secret: config.secret }),
  );

  await expect(
    legacyAuth.start(
      { ...browser, origin: authOrigin },
      {
        intent: { action: 'link-google' },
        method: 'passkey',
        verifier: verifier(),
      },
      'en',
    ),
  ).resolves.toHaveProperty('launchUrl');

  expect(linking.launchRef).toBeDefined();

  const [row] = await fixture.resource.db.select().from(flows).where(eq(flows.id, started.operationId));

  await fixture.resource.db
    .update(flows)
    .set({
      data: { changeProof: { ...row.data.changeProof!, action: '__proto__' } },
    })
    .where(eq(flows.id, started.operationId));

  await expect(service.launch(browser.sid, { launchRef: started.launchRef! })).rejects.toMatchObject(required);
});

it('rolls back TOTP verification when the flow expires during verification or the factor cannot be read', async () => {
  const browser = await account();
  const enrollmentSid = await session();
  const enrollment = await enroll(browser.user, enrollmentSid, 48);
  const factors = authService(Factors, fixture.resource.db, config);
  const service = authService(ChangeProof, fixture.resource.db, config, [{ provide: Factors, useValue: factors }]);
  const secret = verifier();
  const { operationId, expiresAt } = await service.start(
    browser,
    { method: 'totp', verifier: secret, intent: password },
    'en',
  );
  const code = await generate({ secret: enrollment.secret });
  const input = { operationId, verifier: secret, code };
  const original = factors.verify.bind(factors);
  let clock: ReturnType<typeof vi.spyOn> | undefined;
  const spy = vi.spyOn(factors, 'verify').mockImplementationOnce(async (...args) => {
    await original(...args);

    clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt) + 1);
  });

  try {
    await expect(service.verify(browser, input)).rejects.toMatchObject(required);
  } finally {
    clock?.mockRestore();
    spy.mockRestore();
  }

  await fixture.resource.db
    .update(totpEnrollments)
    .set({ encryptedSecret: 'synthetic-invalid' })
    .where(eq(totpEnrollments.id, enrollment.id));

  await expect(service.verify(browser, input)).rejects.toThrow('totp_secret_invalid');

  const [row] = await fixture.resource.db.select().from(flows).where(eq(flows.id, operationId));

  expect(row.attempts).toBe(0);
});
