import { randomUUID } from 'node:crypto';

import { authSchema, createDatabase } from '@visomi-stack/backend-db';
import { AuthMail } from '@visomi-stack/backend-shared';
import { authenticator } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { and, eq, isNull } from 'drizzle-orm';
import { generate } from 'otplib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { EmailIdentity } from '../../src/auth/email/service';
import { Methods } from '../../src/auth/methods/service';
import { FirstPasskeyProof } from '../../src/auth/passkeys/first-proof';
import { principal } from '../../src/auth/shared/identity';
import { Passkeys } from '../../src/auth/passkeys/service';
import { authConfig } from '../../src/auth/shared/config';
import { encryptSecret, totpSetup } from '../../src/auth/totp/secrets';
import { digest } from '../../src/auth/shared/secrets';
import { authService, sessionStore } from '../support/injection';

const origin = 'https://vault.example.test';
const authOrigin = 'https://auth.example.test';
const config = authConfig({
  origin,
  authOrigin,
  appOrigin: 'https://app.example.test',
  rpId: 'example.test',
  secret: 'synthetic-session-secret-with-32-bytes',
  singlePasskeySignup: 'preview',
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

async function session(): Promise<string> {
  const sid = randomUUID();
  const store = sessionStore(resource.pool);

  await new Promise<void>((resolve, reject) =>
    store.set(sid, { cookie: { maxAge: 60000 } } as never, (error) => (error ? reject(error) : resolve())),
  );

  return sid;
}

async function register(address = `${randomUUID()}@example.test`) {
  const sid = await session();
  const device = authenticator();
  const pending = await passkeys.registrationOptions(sid, undefined, address, 'combined');
  const response = device.register(pending.options.challenge, origin, config.vaultRpId);
  const user = await passkeys.register(sid, pending.challengeId, response, undefined, { origin, purpose: 'combined' });

  return { sid, device, user, pending, response, address };
}

it('keeps combined registration replay-safe and verifies sign-in and vault use after signup is turned off', async () => {
  const { sid, device, user, pending, response, address } = await register();

  await expect(
    passkeys.register(sid, pending.challengeId, response, undefined, { origin, purpose: 'combined' }),
  ).rejects.toMatchObject({ code: 'challenge_invalid' });

  await resource.db.update(users).set({ email: address, emailVerifiedAt: new Date() }).where(eq(users.id, user.id));

  const issued = authService(Passkeys, resource.db, { ...config, singlePasskeySignup: 'off' });
  const login = await issued.authenticationOptions(sid, 'combined');
  const proof = device.authenticate(login.options.challenge, origin, config.vaultRpId, { userId: user.id });
  const full = await issued.authenticate(sid, login.challengeId, proof, { origin, purpose: 'combined' });

  expect(full).toMatchObject({ level: 'full', id: user.id, methodId: user.methodId });

  await expect(
    issued.authenticate(sid, login.challengeId, proof, { origin, purpose: 'combined' }),
  ).rejects.toMatchObject({ code: 'challenge_invalid' });

  const unlock = await issued.vaultAuthenticationOptions(sid, full);

  expect(unlock.combinedCredentialIds).toEqual([response.id]);
  const assertion = device.authenticate(unlock.options.challenge, origin, config.vaultRpId);

  await expect(issued.verifyVaultAuthentication(sid, full, unlock.challengeId, assertion)).resolves.toBeUndefined();

  await expect(issued.list(full, 'vault-unlock')).resolves.toEqual([expect.objectContaining({ combined: true })]);

  await expect(issued.list(full)).resolves.toEqual([expect.objectContaining({ combined: true })]);

  await expect(issued.revoke(sid, full, user.credentialId)).rejects.toMatchObject({ code: 'credential_not_found' });

  await expect(issued.revoke(sid, full, user.credentialId, 'vault-unlock')).rejects.toMatchObject({
    code: 'last_access_method',
  });

  await resource.db.update(users).set({ passwordHash: 'synthetic-other-sign-in' }).where(eq(users.id, user.id));

  await issued.revoke(sid, full, user.credentialId, 'vault-unlock');

  const [key] = await resource.db.select().from(credentials).where(eq(credentials.id, user.credentialId));

  expect(key.revokedAt).toBeInstanceOf(Date);

  await expect(issued.list(full, 'vault-unlock')).resolves.toEqual([]);

  await expect(issued.list(full)).resolves.toEqual([]);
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

  await resource.db.update(credentials).set({ purpose: 'sign-in' }).where(eq(credentials.id, user.credentialId));

  await expect(email.resumeCombinedVerification(sid, user)).resolves.toBeUndefined();

  await resource.db.update(credentials).set({ purpose: 'combined' }).where(eq(credentials.id, user.credentialId));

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

  await expect(email.resumeCombinedVerification(sid, user)).resolves.toEqual({ flowId: id, expiresAt });

  await expect(email.resumeCombinedVerification(next, user)).resolves.toEqual({ flowId: id, expiresAt });

  const [flow] = await resource.db.select().from(flows).where(eq(flows.id, id));

  expect(flow.sessionId).toBe(next);

  await resource.db.update(flows).set({ attempts: 5 }).where(eq(flows.id, id));

  await expect(email.resumeCombinedVerification(next, user)).rejects.toMatchObject({ status: 400 });
});

it('lists one combined passkey and rejects wrong-purpose and foreign credentials', async () => {
  const { sid, device, user, address } = await register();

  await resource.db.update(users).set({ email: address, emailVerifiedAt: new Date() }).where(eq(users.id, user.id));

  const login = await passkeys.authenticationOptions(sid, 'combined');
  const proof = device.authenticate(login.options.challenge, origin, config.vaultRpId, { userId: user.id });
  const full = await passkeys.authenticate(sid, login.challengeId, proof, { origin, purpose: 'combined' });
  const legacy = authenticator();
  const otherSid = await session();
  const legacyAddress = `${randomUUID()}@example.test`;
  const pending = await passkeys.registrationOptions(otherSid, undefined, legacyAddress);
  const registration = legacy.register(pending.options.challenge, authOrigin, config.rpId);
  const other = await passkeys.register(otherSid, pending.challengeId, registration, 'Device passkey', {
    origin: authOrigin,
  });

  await resource.db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, other.id));

  const legacyLogin = await passkeys.authenticationOptions(otherSid);
  const legacyProof = legacy.authenticate(legacyLogin.options.challenge, authOrigin, config.rpId);
  const legacyFull = await passkeys.authenticate(otherSid, legacyLogin.challengeId, legacyProof, {
    origin: authOrigin,
  });
  const methods = authService(Methods, resource.db, config);
  const combinedMethods = await methods.overview(full, sid);
  const legacyMethods = await methods.overview(legacyFull, otherSid);

  expect(combinedMethods.passkeys).toEqual([expect.objectContaining({ id: user.credentialId, combined: true })]);
  expect(legacyMethods.passkeys).toEqual([{ id: other.credentialId, label: 'Device passkey' }]);

  await expect(passkeys.registrationOptions(sid, full, undefined, 'vault-unlock')).rejects.toMatchObject({
    status: 409,
    code: 'active_passkey_exists',
  });

  const vaultDevice = authenticator();
  const vaultSid = await session();
  const [vaultUser] = await resource.db
    .insert(users)
    .values({
      id: randomUUID(),
      email: `${randomUUID()}@example.test`,
      emailVerifiedAt: new Date(),
      passwordHash: 'synthetic-password-hash',
    })
    .returning();
  const vaultOwner = principal(vaultUser, 'password');
  const vaultRegistration = await passkeys.registrationOptions(vaultSid, vaultOwner, undefined, 'vault-unlock');
  const localPasskey = vaultDevice.register(vaultRegistration.options.challenge, origin, config.vaultRpId);

  await passkeys.register(vaultSid, vaultRegistration.challengeId, localPasskey, undefined, {
    user: vaultOwner,
    origin,
    purpose: 'vault-unlock',
  });

  const signIn = await passkeys.authenticationOptions(sid, 'combined');
  const wrongSignIn = vaultDevice.authenticate(signIn.options.challenge, origin, config.vaultRpId);

  await expect(
    passkeys.authenticate(sid, signIn.challengeId, wrongSignIn, { origin, purpose: 'combined' }),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  const unlock = await passkeys.vaultAuthenticationOptions(sid, full);
  const wrongUnlock = legacy.authenticate(unlock.options.challenge, origin, config.vaultRpId);

  await expect(passkeys.verifyVaultAuthentication(sid, full, unlock.challengeId, wrongUnlock)).rejects.toMatchObject({
    code: 'passkey_invalid',
  });

  const foreignUnlock = await passkeys.vaultAuthenticationOptions(sid, full);
  const foreignAssertion = vaultDevice.authenticate(foreignUnlock.options.challenge, origin, config.vaultRpId, {
    userId: vaultUser.id,
  });

  await expect(
    passkeys.verifyVaultAuthentication(sid, full, foreignUnlock.challengeId, foreignAssertion),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });
});

it('refuses combined verification after the switch turns off and across sessions', async () => {
  const sid = await session();
  const other = await session();
  const pending = await passkeys.registrationOptions(sid, undefined, `${randomUUID()}@example.test`, 'combined');
  const device = authenticator();
  const response = device.register(pending.options.challenge, origin, config.vaultRpId);
  const enabled = { origin, purpose: 'combined' as const };
  const disabled = authService(Passkeys, resource.db, { ...config, singlePasskeySignup: 'off' });

  await expect(disabled.register(sid, pending.challengeId, response, undefined, enabled)).rejects.toMatchObject({
    code: 'permission_denied',
  });

  await expect(passkeys.register(other, pending.challengeId, response, undefined, enabled)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  const user = await passkeys.register(sid, pending.challengeId, response, undefined, enabled);
  const login = await passkeys.authenticationOptions(sid, 'combined');
  const proof = device.authenticate(login.options.challenge, origin, config.vaultRpId, { userId: user.id });

  await expect(passkeys.authenticate(other, login.challengeId, proof, enabled)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  await expect(passkeys.authenticate(sid, login.challengeId, proof, enabled)).resolves.toMatchObject({ id: user.id });
});

it('requires the discovery handle and checks combined vault handle and backup eligibility', async () => {
  const { user, sid, device } = await register();

  await expect(passkeys.hasCombinedRegistration(device.id, user.id)).resolves.toBe(true);

  await expect(passkeys.hasCombinedRegistration(device.id, randomUUID())).resolves.toBe(false);

  await expect(passkeys.hasCombinedRegistration(authenticator().id, user.id)).resolves.toBe(false);

  await expect(
    passkeys.authenticationOptions(sid, 'combined', { credentialId: authenticator().id }),
  ).rejects.toMatchObject({
    code: 'passkey_invalid',
  });

  const wrong = await register();
  const constrainedToWrongAccount = await passkeys.authenticationOptions(sid, 'combined', { subjectId: wrong.user.id });
  const conflicting = device.authenticate(constrainedToWrongAccount.options.challenge, origin, config.vaultRpId);

  await expect(
    passkeys.authenticate(sid, constrainedToWrongAccount.challengeId, conflicting, { origin, purpose: 'combined' }),
  ).rejects.toMatchObject({ code: 'identity_mismatch' });

  const pinned = await passkeys.authenticationOptions(sid, 'combined', { credentialId: wrong.device.id });
  const unlisted = device.authenticate(pinned.options.challenge, origin, config.vaultRpId, { userId: user.id });

  await expect(
    passkeys.authenticate(sid, pinned.challengeId, unlisted, { origin, purpose: 'combined' }),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  const constrained = await passkeys.authenticationOptions(sid, 'combined', { subjectId: user.id });

  expect(constrained.options.allowCredentials).toEqual([expect.objectContaining({ id: device.id })]);

  const constrainedProof = device.authenticate(constrained.options.challenge, origin, config.vaultRpId);

  await expect(
    passkeys.authenticate(sid, constrained.challengeId, constrainedProof, { origin, purpose: 'combined' }),
  ).resolves.toMatchObject({ id: user.id });

  const options = await passkeys.authenticationOptions(sid, 'combined');
  const missing = device.authenticate(options.options.challenge, origin, config.vaultRpId);

  await expect(
    passkeys.authenticate(sid, options.challengeId, missing, { origin, purpose: 'combined' }),
  ).rejects.toMatchObject({
    code: 'passkey_invalid',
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
  const signIn = { origin, purpose: 'combined' as const };
  const stepUp = { ...signIn, intent: 'synthetic-signed-intent' };
  const issueStepUp = () =>
    passkeys.authenticationOptions(sid, 'combined', {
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

  const login = await passkeys.authenticationOptions(sid, 'combined');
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
      passkeys.registrationOptions(sid, current, undefined, 'combined', { flowId, factor: { kind: 'email', code } });
    const context = { user: current, purpose: 'combined' as const, first: true as const, origin };
    const device = authenticator();

    await expect(options(firstSid, randomUUID(), '000000')).rejects.toMatchObject({ code: 'verification_failed' });

    await expect(
      passkeys.register(firstSid, randomUUID(), device.register('AQ', origin, config.vaultRpId), undefined, context),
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

    const results = await Promise.allSettled([
      passkeys.register(
        firstSid,
        a.challengeId,
        device.register(a.options.challenge, origin, config.vaultRpId),
        undefined,
        context,
      ),
      passkeys.register(
        secondSid,
        b.challengeId,
        authenticator().register(b.options.challenge, origin, config.vaultRpId),
        undefined,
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
    enrollment.registrationOptions(sessionId, current, undefined, 'combined', { flowId, factor: { kind, code } });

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
      undefined,
      { user: current, purpose: 'combined', first: true, origin },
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
      undefined,
      { user: current, purpose: 'combined', first: true, origin },
    ),
  ).rejects.toMatchObject({ code: 'challenge_invalid' });
});
