import { randomBytes, randomUUID } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { eq, sql } from 'drizzle-orm';
import { generate } from 'otplib';
import { expect, it } from 'vitest';

import { password } from './support/auth';
import { googleAuthenticationFixture } from './support/google';

const { fixture: f, login, passkeyAccount } = googleAuthenticationFixture();

type Browser = Awaited<ReturnType<typeof f.client>>;
const accountPath = '/google/account';

function session(browser: Browser) {
  return browser.call('GET', '/session');
}

function completePassword(browser: Browser, flowId: string, code: string, kind = 'email') {
  return browser.call('POST', `${accountPath}/password/verify`, { flowId, factor: { kind, code } });
}

async function startPassword(browser: Browser, flowId: string, value = password) {
  return browser.call('POST', `${accountPath}/password/start`, { flowId, password: value });
}

async function identities(subject: string) {
  return f.db.select().from(authSchema.federatedIdentities).where(eq(authSchema.federatedIdentities.subject, subject));
}

async function passkeyOptions(browser: Browser, vault: Browser, flowId: string) {
  const verifier = randomBytes(32).toString('base64url');
  const launch = await browser.call('POST', `${accountPath}/passkey/start`, { flowId, verifier });

  expect(launch.status).toBe(200);
  const options = await vault.call('POST', `${accountPath}/vault/options`, { launchRef: launch.data.launchRef });

  expect(options.status).toBe(200);
  expect(options.data.options).toMatchObject({ userVerification: 'required' });
  expect(options.data.options.extensions).toBeUndefined();

  return { verifier, options: options.data, launchRef: launch.data.launchRef as string };
}

it('requires the verified account password and email factor before linking and signs in directly on return', async () => {
  const email = `${randomUUID()}@gmail.com`;
  const subject = randomUUID();
  const { userId } = await f.signup(email);
  const before = await f.db.select().from(authSchema.users).where(eq(authSchema.users.id, userId));
  const { browser, result } = await login(email, subject);
  const initialCookie = browser.cookie;

  expect(result).toMatchObject({
    status: 202,
    data: { factor: 'account', methods: { passkey: false, password: true } },
  });
  expect(result.data.email).toBeUndefined();

  await expect(identities(subject)).resolves.toEqual([]);

  await expect(session(browser)).resolves.toMatchObject({ data: { access: 'anonymous' } });

  const factor = await startPassword(browser, result.data.flowId);

  expect(factor).toMatchObject({ status: 202, data: { factor: 'email' } });
  const code = f.lastCode(email);

  await expect(
    browser.call('POST', '/password/verify', {
      flowId: factor.data.flowId,
      factor: { kind: 'email', code },
    }),
  ).resolves.toMatchObject({ status: 400 });

  await expect(completePassword(browser, factor.data.flowId, 'bad')).resolves.toMatchObject({ status: 400 });

  await expect(identities(subject)).resolves.toEqual([]);

  const completed = await completePassword(browser, factor.data.flowId, code);

  expect(completed).toMatchObject({ status: 200, data: { access: 'full', method: 'google', user: { id: userId } } });
  expect(browser.cookie).not.toBe(initialCookie);

  await expect(session(browser)).resolves.toMatchObject({ data: { access: 'full', user: { id: userId } } });

  const returningGoogle = await login(email, subject);

  expect(returningGoogle.result).toMatchObject({ status: 200, data: { user: { id: userId } } });
  const after = await f.db.select().from(authSchema.users).where(eq(authSchema.users.email, email));

  expect(after).toHaveLength(1);
  expect(after[0].passwordHash).toBe(before[0].passwordHash);
});

it.each(['gmail.com', 'example.test'])(
  'retains a verified passkey account through Google login for %s',
  async (domain) => {
    const email = `${randomUUID()}@${domain}`;
    const account = await passkeyAccount(email);
    const before = await f.db.select().from(authSchema.users).where(eq(authSchema.users.id, account.userId));

    await account.browser.call('POST', '/logout', {});

    const subject = randomUUID();
    const google = await login(email, subject);
    let pending = google.result;

    if (domain === 'example.test') {
      expect(pending).toMatchObject({ status: 202, data: { factor: 'email' } });
      const verifiedEmail = await google.browser.call('POST', '/google/email/verify', {
        flowId: pending.data.flowId,
        code: f.lastCode(email),
      });

      pending = verifiedEmail;
    }

    expect(pending).toMatchObject({
      status: 202,
      data: { factor: 'account', methods: { passkey: true, password: false } },
    });
    const flowId = pending.data.flowId as string;
    const vault = await f.client();
    const { verifier, options, launchRef } = await passkeyOptions(google.browser, vault, flowId);
    const other = await f.client();

    await expect(other.call('POST', `${accountPath}/vault/options`, { launchRef })).resolves.toMatchObject({
      status: 400,
    });

    const assertion = account.device.authenticate(options.options.challenge, f.origin, f.runtime.config.vaultRpId, {
      userId: account.userId,
    });
    const proved = await vault.call('POST', `${accountPath}/vault/verify`, {
      operationId: options.operationId,
      challengeId: options.challengeId,
      response: assertion,
    });

    expect(proved.status).toBe(200);

    await expect(session(vault)).resolves.toMatchObject({ data: { access: 'anonymous' } });

    await expect(identities(subject)).resolves.toEqual([]);

    const completion = { flowId, verifier, completion: proved.data.completion };

    await expect(other.call('POST', `${accountPath}/passkey/complete`, completion)).resolves.toMatchObject({
      status: 400,
    });

    await expect(vault.call('POST', `${accountPath}/passkey/complete`, completion)).resolves.toMatchObject({
      status: 400,
    });

    await expect(
      google.browser.call('POST', `${accountPath}/passkey/complete`, {
        ...completion,
        verifier: randomBytes(32).toString('base64url'),
      }),
    ).resolves.toMatchObject({ status: 400 });

    const result = await google.browser.call('POST', `${accountPath}/passkey/complete`, completion);

    expect(result).toMatchObject({
      status: 200,
      data: { access: 'full', method: 'google', user: { id: account.userId } },
    });

    await expect(google.browser.call('POST', `${accountPath}/passkey/complete`, completion)).resolves.toMatchObject({
      status: 403,
    });

    const users = await f.db.select().from(authSchema.users).where(eq(authSchema.users.email, email));

    expect(users).toHaveLength(1);
    expect(users[0].emailVerifiedAt).toEqual(before[0].emailVerifiedAt);
    expect(users[0].passwordHash).toBeNull();
    const keys = await google.browser.call('GET', '/vault/unlock-passkeys');

    expect(keys.data.credentials).toEqual(account.credentials);

    await google.browser.call('POST', '/logout', {});

    const returning = await f.client();
    const challenge = await returning.call('POST', '/passkeys/combined/authentication/options', {});

    expect(challenge.status).toBe(200);
    const returned = await returning.call('POST', '/passkeys/combined/authentication/verify', {
      challengeId: challenge.data.challengeId,
      response: account.device.authenticate(challenge.data.options.challenge, f.origin, f.runtime.config.vaultRpId, {
        userId: account.userId,
      }),
    });

    expect(returned.status).toBe(200);
    expect(returned.data).toMatchObject({ access: 'full', method: 'passkey', user: { id: account.userId } });
    const linkedIdentities = await f.db
      .select()
      .from(authSchema.federatedIdentities)
      .where(eq(authSchema.federatedIdentities.userId, account.userId));

    expect(linkedIdentities).toHaveLength(1);
  },
);

it.each(['cancel', 'expiry', 'version', 'email', 'unverified', 'linked here', 'linked elsewhere'] as const)(
  'refuses to link after %s changes the pending confirmation',
  async (change) => {
    const email = `${randomUUID()}@gmail.com`;
    const subject = randomUUID();
    const account = await f.signup(email);
    const { browser, result } = await login(email, subject);
    const factor = await startPassword(browser, result.data.flowId);
    const code = f.lastCode(email);

    switch (change) {
      case 'cancel':
        await expect(
          browser.call('POST', `${accountPath}/cancel`, { flowId: result.data.flowId }),
        ).resolves.toMatchObject({ status: 200 });

        break;
      case 'expiry':
        await f.db
          .update(authSchema.flows)
          .set({ expiresAt: new Date(Date.now() - 1000) })
          .where(eq(authSchema.flows.id, result.data.flowId));

        break;
      case 'version':
        await f.db
          .update(authSchema.users)
          .set({ authVersion: sql`${authSchema.users.authVersion} + 1` })
          .where(eq(authSchema.users.id, account.userId));

        break;
      case 'email':
        await f.db
          .update(authSchema.users)
          .set({ email: `${randomUUID()}@gmail.com` })
          .where(eq(authSchema.users.id, account.userId));

        break;
      case 'unverified':
        await f.db
          .update(authSchema.users)
          .set({ emailVerifiedAt: null })
          .where(eq(authSchema.users.id, account.userId));

        break;
      case 'linked here':
      case 'linked elsewhere': {
        let owner = account;

        if (change === 'linked elsewhere') {
          const other = await f.signup();

          owner = other;
        }

        await f.db
          .insert(authSchema.federatedIdentities)
          .values({ id: randomUUID(), userId: owner.userId, issuer: 'https://accounts.google.com', subject });

        break;
      }
    }

    const before = await identities(subject);

    await expect(completePassword(browser, factor.data.flowId, code)).resolves.toMatchObject({ status: 400 });

    await expect(identities(subject)).resolves.toEqual(before);

    await expect(session(browser)).resolves.toMatchObject({ data: { access: 'anonymous' } });
  },
);

it('uses a single transaction for the provider link, pending proof and authenticated session', async () => {
  const account = await f.signup(`${randomUUID()}@gmail.com`);
  const subject = randomUUID();
  const { browser, result } = await login(account.email, subject);
  const factor = await startPassword(browser, result.data.flowId);
  const code = f.lastCode(account.email);

  await f.forceRollback('insert', 'auth_sessions', () => completePassword(browser, factor.data.flowId, code));

  await expect(identities(subject)).resolves.toEqual([]);

  await expect(session(browser)).resolves.toMatchObject({ data: { access: 'anonymous' } });

  const attempts = await Promise.all([
    completePassword(browser, factor.data.flowId, code),
    completePassword(browser, factor.data.flowId, code),
  ]);

  expect(attempts.filter(({ status }) => status === 200)).toHaveLength(1);
  expect(attempts.filter(({ status }) => status >= 400)).toHaveLength(1);

  await expect(identities(subject)).resolves.toHaveLength(1);
});

it('requires the configured TOTP factor after the existing password', async () => {
  const { browser: owner, email, userId } = await f.signup(`${randomUUID()}@gmail.com`);
  const emailCode = f.lastCode(email);
  const proof = await f.prove(owner, { action: 'setup-totp' }, email);
  const setup = await owner.call('POST', '/totp/setup', { proof });
  const code = await generate({ secret: setup.data.secret });
  const enrolled = await owner.call('POST', '/totp/confirm', { enrollmentId: setup.data.enrollmentId, code });

  expect(enrolled.status).toBe(200);

  await f.establishTotp(owner, setup.data.enrollmentId);

  const subject = randomUUID();
  const { browser, result } = await login(email, subject);
  const factor = await startPassword(browser, result.data.flowId);

  expect(factor).toMatchObject({ status: 202, data: { factor: 'totp' } });

  await expect(completePassword(browser, factor.data.flowId, emailCode)).resolves.toMatchObject({
    status: 400,
  });

  await expect(identities(subject)).resolves.toEqual([]);

  await expect(completePassword(browser, factor.data.flowId, code, 'totp')).resolves.toMatchObject({
    status: 200,
    data: { user: { id: userId } },
  });
});

it('rejects assertions without user verification or from a different account or frame', async () => {
  const email = `${randomUUID()}@gmail.com`;
  const account = await passkeyAccount(email);
  const other = await passkeyAccount(`${randomUUID()}@gmail.com`);
  const subject = randomUUID();
  const { browser, result } = await login(email, subject);
  const vault = await f.client();
  const flowId = result.data.flowId as string;
  const { options } = await passkeyOptions(browser, vault, flowId);
  const { operationId } = options;
  let current = options;

  for (const failure of ['user verification', 'credential', 'frame'] as const) {
    const device = failure === 'credential' ? other.device : account.device;
    const response = device.authenticate(current.options.challenge, f.origin, f.runtime.config.vaultRpId, {
      userId: account.userId,
      verified: failure !== 'user verification',
      assertion: { crossOrigin: failure === 'frame' },
    });

    const asserted = await vault.call('POST', `${accountPath}/vault/verify`, {
      operationId,
      challengeId: current.challengeId,
      response,
    });

    expect(asserted).toMatchObject({ status: 400, data: { error: 'passkey_invalid' } });
    const retry = await vault.call('POST', `${accountPath}/vault/options`, { operationId });

    expect(retry.status).toBe(200);
    current = retry.data;
  }

  await expect(identities(subject)).resolves.toEqual([]);

  await expect(session(browser)).resolves.toMatchObject({ data: { access: 'anonymous' } });
});

it('offers recovery when the verified account has no password or active passkey', async () => {
  const { userId, email } = await f.signup(`${randomUUID()}@gmail.com`);

  await f.db.update(authSchema.users).set({ passwordHash: null }).where(eq(authSchema.users.id, userId));

  const subject = randomUUID();
  const { browser, result } = await login(email, subject);

  expect(result).toMatchObject({
    status: 202,
    data: { factor: 'account', methods: { passkey: false, password: false } },
  });

  await expect(startPassword(browser, result.data.flowId)).resolves.toMatchObject({ status: 401 });

  await expect(identities(subject)).resolves.toEqual([]);

  await expect(session(browser)).resolves.toMatchObject({ data: { access: 'anonymous' } });
});

it('checks CSRF and origin and bounds attempts per flow and password starts per account', async () => {
  const { email } = await f.signup(`${randomUUID()}@gmail.com`);
  const subject = randomUUID();
  const { browser, result } = await login(email, subject);
  const flowId = result.data.flowId as string;

  const invalidHeaders: Record<string, string>[] = [
    { origin: 'https://other.example.test' },
    { 'x-csrf-token': 'invalid' },
  ];

  for (const headers of invalidHeaders) {
    await expect(
      browser.call('POST', `${accountPath}/password/start`, { flowId, password }, headers),
    ).resolves.toMatchObject({ status: 403 });
  }

  for (let i = 0; i < 5; i++) {
    await expect(startPassword(browser, flowId, 'wrong')).resolves.toMatchObject({ status: 401 });
  }

  await expect(startPassword(browser, flowId)).resolves.toMatchObject({ status: 400 });

  const other = await login(email, subject);

  for (let i = 0; i < 4; i++) {
    await expect(startPassword(other.browser, other.result.data.flowId, 'wrong')).resolves.toMatchObject({
      status: 401,
    });
  }

  await expect(startPassword(other.browser, other.result.data.flowId)).resolves.toMatchObject({ status: 429 });

  await expect(identities(subject)).resolves.toEqual([]);

  await expect(session(browser)).resolves.toMatchObject({ data: { access: 'anonymous' } });
});
