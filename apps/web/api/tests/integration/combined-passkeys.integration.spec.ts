import { randomUUID } from 'node:crypto';

import { authSchema, createDatabase } from '@visomi-stack/backend-db';
import { AuthMail } from '@visomi-stack/backend-shared';
import { authenticator } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { and, eq, isNull } from 'drizzle-orm';
import { generate } from 'otplib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ChangeProof } from '../../src/auth/change-proof/service';
import { EmailIdentity } from '../../src/auth/email/service';
import { FirstPasskeyProof } from '../../src/auth/passkeys/first-proof';
import { principal } from '../../src/auth/shared/identity';
import { Passkeys } from '../../src/auth/passkeys/service';
import { authConfig } from '../../src/auth/shared/config';
import { encryptSecret, totpSetup } from '../../src/auth/totp/secrets';
import { digest } from '../../src/auth/shared/secrets';
import { authService, sessionStore } from '../support/injection';

import { passkeyChangeAuthorization } from './support/change-proof';

const origin = 'https://vault.example.test';
const authOrigin = 'https://auth.example.test';
const config = authConfig({
  origin,
  authOrigin,
  appOrigin: 'https://app.example.test',
  googleClientId: 'synthetic-google-client',
  secret: 'synthetic-session-secret-with-32-bytes',
});
const { credentials, flows, users } = authSchema;
let postgres: Awaited<ReturnType<typeof testPostgres>>;
let resource: ReturnType<typeof createDatabase>;
let passkeys: Passkeys;
let email: EmailIdentity;

beforeAll(async () => {
  const isolated = await testPostgres();

  postgres = isolated;
  resource = createDatabase(postgres.url);
  passkeys = authService(Passkeys, resource.db, config);
  email = authService(EmailIdentity, resource.db, config);
}, 120000);

afterAll(async () => {
  await resource?.close();

  await postgres?.stop();
}, 120000);

async function session(current?: Express.User): Promise<string> {
  const sid = randomUUID();
  const store = sessionStore(resource.pool);

  await new Promise<void>((resolve, reject) =>
    store.set(sid, { cookie: { maxAge: 60000 }, ...(current && { passport: { user: current } }) } as never, (error) =>
      error ? reject(error) : resolve(),
    ),
  );

  return sid;
}

async function register(address = `${randomUUID()}@example.test`) {
  const sid = await session();
  const device = authenticator();
  const pending = await passkeys.registrationOptions(sid, undefined, address);
  const response = device.register(pending.options.challenge, origin, config.vaultRpId);
  const user = await passkeys.register(sid, pending.challengeId, response, {});

  return { sid, device, user, pending, response, address };
}

it('keeps combined registration replay-safe and verifies sign-in and vault use on the Vault origin', async () => {
  const { sid, device, user, pending, response, address } = await register();

  await expect(passkeys.register(sid, pending.challengeId, response, {})).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  await resource.db.update(users).set({ email: address, emailVerifiedAt: new Date() }).where(eq(users.id, user.id));

  const login = await passkeys.authenticationOptions(sid);
  const proof = device.authenticate(login.options.challenge, origin, config.vaultRpId, { userId: user.id });
  const full = await passkeys.authenticate(sid, login.challengeId, proof);

  expect(full).toMatchObject({ level: 'full', id: user.id, methodId: user.methodId });

  await expect(passkeys.authenticate(sid, login.challengeId, proof)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  const unlock = await passkeys.vaultAuthenticationOptions(sid, full);

  expect(unlock.options.allowCredentials).toEqual([{ id: response.id, type: 'public-key' }]);
  const assertion = device.authenticate(unlock.options.challenge, origin, config.vaultRpId);

  await expect(passkeys.verifyVaultAuthentication(sid, full, unlock.challengeId, assertion)).resolves.toBeUndefined();

  await expect(passkeys.list(full)).resolves.toEqual([expect.objectContaining({ credentialId: response.id })]);

  const removalSid = await session(full);
  const authorization = await passkeyChangeAuthorization(
    authService(ChangeProof, resource.db, config),
    { sid: removalSid, current: full, origin },
    device,
    config.vaultRpId,
    { action: 'remove-passkey', target: user.credentialId },
  );

  await expect(passkeys.revoke(removalSid, full, user.credentialId, authorization)).rejects.toMatchObject({
    code: 'last_access_method',
  });

  await resource.db.update(users).set({ passwordHash: 'synthetic-other-sign-in' }).where(eq(users.id, user.id));

  await expect(passkeys.revoke(removalSid, full, user.credentialId)).rejects.toMatchObject({
    code: 'change_proof_required',
  });

  await passkeys.revoke(removalSid, full, user.credentialId, authorization);

  const [key] = await resource.db.select().from(credentials).where(eq(credentials.id, user.credentialId));

  expect(key.revokedAt).toBeInstanceOf(Date);

  await expect(passkeys.list(full)).resolves.toEqual([]);
});

it('resumes the original unverified email challenge from a new authenticated session', async () => {
  const { user, sid, address } = await register();
  const next = await session();
  const id = randomUUID();
  const expiresAt = new Date(Date.now() + 60_000);

  await expect(email.resumeCombinedVerification(sid, user)).resolves.toBeUndefined();

  await expect(email.resumeCombinedVerification(sid, { ...user, level: 'full' })).resolves.toBeUndefined();

  await expect(email.resumeCombinedVerification(sid, { ...user, method: 'password' })).resolves.toBeUndefined();

  await expect(email.resumeCombinedVerification(sid, { ...user, methodId: undefined })).resolves.toBeUndefined();

  await resource.db.update(users).set({ email: null }).where(eq(users.id, user.id));

  await expect(email.resumeCombinedVerification(sid, user)).resolves.toBeUndefined();

  await resource.db.update(users).set({ email: address, emailVerifiedAt: new Date() }).where(eq(users.id, user.id));

  await expect(email.resumeCombinedVerification(sid, user)).resolves.toBeUndefined();

  await resource.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, user.id));

  await resource.db.insert(flows).values({
    id,
    sessionId: sid,
    userId: user.id,
    authVersion: user.version,
    email: address,
    purpose: 'email_verify',
    codeHash: 'synthetic-email-verification',
    expiresAt,
  });

  const signingKey = eq(credentials.id, user.credentialId);

  await resource.db.update(credentials).set({ rpId: 'other.example.test' }).where(signingKey);

  await expect(email.resumeCombinedVerification(next, user)).resolves.toBeUndefined();

  await resource.db.update(credentials).set({ rpId: config.vaultRpId }).where(signingKey);

  await expect(email.resumeCombinedVerification(sid, user)).resolves.toEqual({ flowId: id, expiresAt });

  await expect(email.resumeCombinedVerification(next, user)).resolves.toEqual({ flowId: id, expiresAt });

  const [flow] = await resource.db.select().from(flows).where(eq(flows.id, id));

  expect(flow.sessionId).toBe(next);

  await resource.db.update(flows).set({ attempts: 5 }).where(eq(flows.id, id));

  await expect(email.resumeCombinedVerification(next, user)).rejects.toMatchObject({ status: 400 });
});

it('refuses registration and assertion verification across sessions', async () => {
  const sid = await session();
  const other = await session();
  const pending = await passkeys.registrationOptions(sid, undefined, `${randomUUID()}@example.test`);
  const device = authenticator();
  const response = device.register(pending.options.challenge, origin, config.vaultRpId);

  await expect(passkeys.register(other, pending.challengeId, response, {})).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  const user = await passkeys.register(sid, pending.challengeId, response, {});

  await expect(passkeys.register(sid, pending.challengeId, response, { user })).rejects.toMatchObject({
    code: 'permission_denied',
  });

  const login = await passkeys.authenticationOptions(sid);
  const proof = device.authenticate(login.options.challenge, origin, config.vaultRpId, { userId: user.id });

  await expect(passkeys.authenticate(other, login.challengeId, proof)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  await expect(passkeys.authenticate(sid, login.challengeId, proof)).resolves.toMatchObject({ id: user.id });
});

it('requires the discovery handle and checks combined vault handle and backup eligibility', async () => {
  const { user, sid, device } = await register();

  await expect(passkeys.authenticationOptions(sid, { credentialId: authenticator().id })).rejects.toMatchObject({
    code: 'passkey_invalid',
  });

  const wrong = await register();
  const constrainedToWrongAccount = await passkeys.authenticationOptions(sid, { subjectId: wrong.user.id });
  const conflicting = device.authenticate(constrainedToWrongAccount.options.challenge, origin, config.vaultRpId);

  await expect(passkeys.authenticate(sid, constrainedToWrongAccount.challengeId, conflicting)).rejects.toMatchObject({
    code: 'identity_mismatch',
  });

  const pinned = await passkeys.authenticationOptions(sid, { credentialId: wrong.device.id });
  const unlisted = device.authenticate(pinned.options.challenge, origin, config.vaultRpId, { userId: user.id });

  await expect(passkeys.authenticate(sid, pinned.challengeId, unlisted)).rejects.toMatchObject({
    code: 'passkey_invalid',
  });

  const constrained = await passkeys.authenticationOptions(sid, { subjectId: user.id });

  expect(constrained.options.allowCredentials).toEqual([expect.objectContaining({ id: device.id })]);

  const constrainedProof = device.authenticate(constrained.options.challenge, origin, config.vaultRpId);

  await expect(passkeys.authenticate(sid, constrained.challengeId, constrainedProof)).resolves.toMatchObject({
    id: user.id,
  });

  const options = await passkeys.authenticationOptions(sid);
  const missing = device.authenticate(options.options.challenge, origin, config.vaultRpId);

  await expect(passkeys.authenticate(sid, options.challengeId, missing)).rejects.toMatchObject({
    code: 'passkey_invalid',
  });

  const foreignUnlock = await passkeys.vaultAuthenticationOptions(sid, user);
  const foreign = wrong.device.authenticate(foreignUnlock.options.challenge, origin, config.vaultRpId);

  await expect(passkeys.verifyVaultAuthentication(sid, user, foreignUnlock.challengeId, foreign)).rejects.toMatchObject(
    {
      code: 'passkey_invalid',
    },
  );

  const boundUnlock = await passkeys.vaultAuthenticationOptions(sid, user);
  const bound = device.authenticate(boundUnlock.options.challenge, origin, config.vaultRpId);

  await expect(
    passkeys.verifyVaultAuthentication(sid, wrong.user, boundUnlock.challengeId, bound),
  ).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  for (const flags of [{ userId: randomUUID() }, { assertion: { backupEligible: true } }]) {
    const unlock = await passkeys.vaultAuthenticationOptions(sid, user);
    const proof = device.authenticate(unlock.options.challenge, origin, config.vaultRpId, flags);

    await expect(passkeys.verifyVaultAuthentication(sid, user, unlock.challengeId, proof)).rejects.toMatchObject({
      code: 'passkey_invalid',
    });
  }
});

it('allows only one of two verified claims for the same email', async () => {
  const address = `${randomUUID()}@example.test`;
  const claims = await Promise.all([register(address), register(address)]);
  const code = '123456';
  const pending = await Promise.all(
    claims.map(async ({ sid, user }) => {
      const id = randomUUID();

      await resource.db.insert(flows).values({
        id,
        sessionId: sid,
        userId: user.id,
        authVersion: user.version,
        email: address,
        purpose: 'email_verify',
        codeHash: digest(config.secret, id, code),
        expiresAt: new Date(Date.now() + 60_000),
      });

      return { id, sid, user };
    }),
  );
  const outcomes = await Promise.allSettled(
    pending.map(({ id, sid, user }) => email.emailComplete(sid, user, id, code)),
  );

  expect(outcomes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        status: 'fulfilled',
        value: expect.objectContaining({ user: expect.objectContaining({ level: 'full' }) }),
      }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'email_in_use' }) }),
    ]),
  );
  const matching = await resource.db.select().from(users).where(eq(users.email, address));

  expect(matching.filter(({ emailVerifiedAt }) => emailVerifiedAt)).toHaveLength(1);
});

it('binds step-up to the exact intent and keeps its challenge separate from sign-in', async () => {
  const { user, sid, device } = await register();
  const signIn = {};
  const stepUp = { intent: 'synthetic-signed-intent' };
  const issueStepUp = () =>
    passkeys.authenticationOptions(sid, {
      subjectId: user.id,
      intent: stepUp.intent,
    });
  const assert = (challenge: string) => device.authenticate(challenge, origin, config.vaultRpId, { userId: user.id });

  const step = await issueStepUp();
  const stepResponse = assert(step.options.challenge);

  await expect(passkeys.authenticate(sid, step.challengeId, stepResponse, signIn)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  await expect(
    passkeys.authenticate(sid, step.challengeId, stepResponse, { ...stepUp, intent: 'different-intent' }),
  ).rejects.toMatchObject({ code: 'challenge_invalid' });

  const login = await passkeys.authenticationOptions(sid);
  const loginResponse = assert(login.options.challenge);

  await expect(passkeys.authenticate(sid, login.challengeId, loginResponse, stepUp)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  await expect(passkeys.authenticate(sid, login.challengeId, loginResponse, signIn)).resolves.toMatchObject({
    id: user.id,
  });

  const valid = await issueStepUp();

  await expect(
    passkeys.authenticate(sid, valid.challengeId, assert(valid.options.challenge), stepUp),
  ).resolves.toMatchObject({
    id: user.id,
  });
});

it.each(['password', 'google'] as const)(
  'uses one-time independent proof and serializes first registration for %s',
  async (method) => {
    const [user] = await resource.db
      .insert(users)
      .values({
        id: randomUUID(),
        email: `${randomUUID()}@example.test`,
        emailVerifiedAt: new Date(),
        passwordHash: method === 'password' ? 'synthetic-password-hash' : null,
      })
      .returning();
    const { federatedIdentities } = authSchema;
    let methodId: string | undefined;

    if (method === 'google') {
      const [identity] = await resource.db
        .insert(federatedIdentities)
        .values({ id: randomUUID(), issuer: 'https://accounts.google.com', subject: randomUUID(), userId: user.id })
        .returning();

      methodId = identity.id;
    }

    const current = principal(user, method, methodId);
    const codes: string[] = [];
    const proof = authService(FirstPasskeyProof, resource.db, config, [
      {
        provide: AuthMail,
        useValue: {
          code: async (_recipient: string, _purpose: string, code: string) => {
            codes.push(code);
          },
        },
      },
    ]);
    const [firstSid, secondSid] = await Promise.all([session(), session()]);
    const options = (sid: string, flowId: string, code: string) =>
      passkeys.registrationOptions(sid, current, undefined, { flowId, factor: { kind: 'email', code } });
    const context = { user: current, first: true as const };
    const device = authenticator();

    await expect(options(firstSid, randomUUID(), '000000')).rejects.toMatchObject({ code: 'verification_failed' });

    await expect(
      passkeys.register(firstSid, randomUUID(), device.register('AQ', origin, config.vaultRpId), context),
    ).rejects.toMatchObject({ code: 'challenge_invalid' });

    const expired = await proof.start(firstSid, current, 'en');

    await resource.db
      .update(flows)
      .set({ createdAt: new Date(0), expiresAt: new Date(1) })
      .where(eq(flows.id, expired.flowId));

    await expect(options(firstSid, expired.flowId, codes[0])).rejects.toMatchObject({ code: 'verification_failed' });

    const first = await proof.start(firstSid, current, 'en');
    const second = await proof.start(secondSid, current, 'en');
    const wrong = codes[1] === '000000' ? '000001' : '000000';

    await expect(options(firstSid, first.flowId, wrong)).rejects.toMatchObject({ code: 'verification_failed' });

    await expect(options(secondSid, first.flowId, codes[1])).rejects.toMatchObject({ code: 'verification_failed' });

    const [a, b] = await Promise.all([
      options(firstSid, first.flowId, codes[1]),
      options(secondSid, second.flowId, codes[2]),
    ]);

    await expect(options(firstSid, first.flowId, codes[1])).rejects.toMatchObject({ code: 'verification_failed' });

    const firstRegistration = device.register(a.options.challenge, origin, config.vaultRpId);

    await expect(
      passkeys.register(firstSid, a.challengeId, firstRegistration, {
        ...context,
        user: { ...current, id: randomUUID() },
      }),
    ).rejects.toMatchObject({ code: 'challenge_invalid' });

    const otherDevice = authenticator();
    const results = await Promise.allSettled([
      passkeys.register(firstSid, a.challengeId, firstRegistration, context),
      passkeys.register(
        secondSid,
        b.challengeId,
        otherDevice.register(b.options.challenge, origin, config.vaultRpId),
        context,
      ),
    ]);

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'fulfilled',
          value: expect.objectContaining({ id: user.id, method: 'passkey' }),
        }),
        expect.objectContaining({
          status: 'rejected',
          reason: expect.objectContaining({ status: 409, code: 'active_passkey_exists' }),
        }),
      ]),
    );
    const keys = await resource.db
      .select()
      .from(credentials)
      .where(and(eq(credentials.userId, user.id), isNull(credentials.revokedAt)));

    expect(keys).toMatchObject([{ rpId: config.vaultRpId, purpose: 'combined' }]);

    const nextSid = await session(current);
    const authorization = await passkeyChangeAuthorization(
      authService(ChangeProof, resource.db, config),
      { sid: nextSid, current, origin },
      results[0].status === 'fulfilled' ? device : otherDevice,
      config.vaultRpId,
      { action: 'remove-passkey', target: keys[0].id },
    );

    await passkeys.revoke(nextSid, current, keys[0].id, authorization);

    const next = await proof.start(nextSid, current, 'en');
    const challenge = await options(nextSid, next.flowId, codes[3]);
    const freshDevice = authenticator();

    await expect(
      passkeys.register(
        nextSid,
        challenge.challengeId,
        freshDevice.register(challenge.options.challenge, origin, config.vaultRpId),
        context,
      ),
    ).resolves.toMatchObject({ id: user.id, method: 'passkey' });

    const history = await resource.db.select().from(credentials).where(eq(credentials.userId, user.id));

    expect(history).toHaveLength(2);
    expect(history.find((key) => key.id === keys[0].id)?.revokedAt).toBeInstanceOf(Date);
    expect(history.find((key) => key.revokedAt === null)?.credentialId).toBe(freshDevice.id);
  },
);

it('uses a fresh authenticator code or a single-use backup code when enrolled', async () => {
  const totpKey = Buffer.alloc(32, 7).toString('base64url');
  const settings = { ...config, totpKey };
  const enrollment = authService(Passkeys, resource.db, settings);
  const emailCode = vi
    .fn<(_recipient: string, _purpose: string, code: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  const proof = authService(FirstPasskeyProof, resource.db, settings, [
    { provide: AuthMail, useValue: { code: emailCode } },
  ]);
  const [sid, otherSid] = await Promise.all([session(), session()]);
  const address = `${randomUUID()}@example.test`;
  const [user] = await resource.db
    .insert(users)
    .values({
      id: randomUUID(),
      email: address,
      emailVerifiedAt: new Date(),
      passwordHash: 'synthetic-password-hash',
    })
    .returning();
  const current = principal(user, 'password');
  const { secret } = totpSetup(address);
  const backup = 'ABCDEF12';
  const options = (flowId: string, kind: 'totp' | 'recovery_code' | 'email', code: string, sessionId = sid) =>
    enrollment.registrationOptions(sessionId, current, undefined, { flowId, factor: { kind, code } });

  await expect(proof.start(sid, { ...current, method: 'passkey', methodId: randomUUID() }, 'en')).rejects.toMatchObject(
    {
      code: 'permission_denied',
    },
  );

  const emailProof = await proof.start(sid, current, 'en');
  const otherEmailProof = await proof.start(otherSid, current, 'en');

  await expect(options(emailProof.flowId, 'totp', '123456')).rejects.toMatchObject({ code: 'verification_failed' });

  const emailOptions = await options(emailProof.flowId, 'email', emailCode.mock.calls[0][2]);

  await resource.db.insert(authSchema.totpEnrollments).values({
    id: randomUUID(),
    userId: user.id,
    authVersion: user.authVersion,
    sessionId: sid,
    encryptedSecret: encryptSecret(secret, totpKey),
    status: 'active',
    expiresAt: new Date(Date.now() + 600_000),
  });

  await resource.db.insert(authSchema.recoveryCodes).values({
    id: randomUUID(),
    userId: user.id,
    codeHash: digest(config.secret, `backup:${user.id}`, backup),
  });

  await expect(options(otherEmailProof.flowId, 'email', emailCode.mock.calls[1][2], otherSid)).rejects.toMatchObject({
    code: 'verification_failed',
  });

  await expect(
    enrollment.register(
      sid,
      emailOptions.challengeId,
      authenticator().register(emailOptions.options.challenge, origin, config.vaultRpId),
      { user: current, first: true },
    ),
  ).rejects.toMatchObject({ code: 'verification_failed' });

  const first = await proof.start(sid, current, 'en');
  const code = await generate({ secret });

  expect(first.factor).toBe('totp');

  await expect(options(first.flowId, 'email', code)).rejects.toMatchObject({ code: 'verification_failed' });

  const previous = await options(first.flowId, 'totp', code);
  const second = await proof.start(sid, current, 'en');

  await expect(options(second.flowId, 'totp', code)).rejects.toMatchObject({ code: 'verification_failed' });

  await expect(options(second.flowId, 'recovery_code', backup)).resolves.toMatchObject({
    options: { rp: { id: config.vaultRpId } },
  });

  const third = await proof.start(sid, current, 'en');

  await expect(options(third.flowId, 'recovery_code', backup)).rejects.toMatchObject({ code: 'verification_failed' });

  await expect(
    enrollment.register(
      sid,
      previous.challengeId,
      authenticator().register(previous.options.challenge, origin, config.vaultRpId),
      { user: current, first: true },
    ),
  ).rejects.toMatchObject({ code: 'challenge_invalid' });
});
