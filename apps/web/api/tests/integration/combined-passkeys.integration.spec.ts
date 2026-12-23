import { randomUUID } from 'node:crypto';

import { authSchema, createDatabase } from '@visomi-stack/backend-db';
import { authenticator } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { EmailIdentity } from '../../src/auth/email/service';
import { Methods } from '../../src/auth/methods/service';
import { Passkeys } from '../../src/auth/passkeys/service';
import { authConfig } from '../../src/auth/shared/config';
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

async function register() {
  const sid = await session();
  const device = authenticator();
  const address = `${randomUUID()}@example.test`;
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
  const proof = device.authenticate(login.options.challenge, origin, config.vaultRpId);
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

it('lists combined and legacy sign-in methods with their corresponding management actions', async () => {
  const { sid, device, user, address } = await register();

  await resource.db.update(users).set({ email: address, emailVerifiedAt: new Date() }).where(eq(users.id, user.id));

  const login = await passkeys.authenticationOptions(sid, 'combined');
  const proof = device.authenticate(login.options.challenge, origin, config.vaultRpId);
  const full = await passkeys.authenticate(sid, login.challengeId, proof, { origin, purpose: 'combined' });
  const legacy = authenticator();
  const pending = await passkeys.registrationOptions(sid, full);
  const registration = legacy.register(pending.options.challenge, authOrigin, config.rpId);
  const key = await passkeys.register(sid, pending.challengeId, registration, 'Device passkey', {
    user: full,
    origin: authOrigin,
  });
  const methods = authService(Methods, resource.db, config);
  const overview = await methods.overview(full);

  expect(overview.passkeys).toHaveLength(2);
  expect(overview.passkeys).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: user.credentialId, combined: true }),
      { id: key.credentialId, label: 'Device passkey' },
    ]),
  );

  const vaultDevice = authenticator();
  const vaultRegistration = await passkeys.registrationOptions(sid, full, undefined, 'vault-unlock');
  const localPasskey = vaultDevice.register(vaultRegistration.options.challenge, origin, config.vaultRpId);

  await passkeys.register(sid, vaultRegistration.challengeId, localPasskey, undefined, {
    user: full,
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
});
