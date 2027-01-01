import { randomUUID } from 'node:crypto';

import { authSchema, createDatabase } from '@visomi-stack/backend-db';
import { AuthMail } from '@visomi-stack/backend-shared';
import { authenticator } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { niveVaultProduct } from '@visomi-stack/shared-db';
import { and, eq, isNull } from 'drizzle-orm';
import { generate } from 'otplib';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { principal } from '../../src/auth/shared/identity';
import { Methods } from '../../src/auth/methods/service';
import { PasskeyReplacement } from '../../src/auth/passkeys/replacement';
import { Passkeys } from '../../src/auth/passkeys/service';
import { authConfig } from '../../src/auth/shared/config';
import { encryptSecret, totpSetup } from '../../src/auth/totp/secrets';
import { Access } from '../../src/access/service';
import { KeyDevices } from '../../src/db/devices';
import { authService, sessionStore } from '../support/injection';

import { bootstrapBody, domain, identity, prove } from './support/vault';

const origin = 'https://vault.example.test';
const config = authConfig({
  origin,
  secret: 'synthetic-session-secret-with-32-bytes',
});
const { credentials, flows, users } = authSchema;
let postgres: Awaited<ReturnType<typeof testPostgres>>;
let resource: ReturnType<typeof createDatabase>;
let passkeys: Passkeys;

beforeAll(async () => {
  const isolated = await testPostgres();

  postgres = isolated;
  resource = createDatabase(postgres.url);
  passkeys = authService(Passkeys, resource.db, config);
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
  const pending = await passkeys.registrationOptions(sid, undefined, address);
  const response = device.register(pending.options.challenge, origin, config.vaultRpId);
  const user = await passkeys.register(sid, pending.challengeId, response, {});

  return { sid, device, user, pending, response, address };
}

async function replacementAccount() {
  const { user, sid, device } = await register();
  const [verified] = await resource.db
    .update(users)
    .set({ emailVerifiedAt: new Date() })
    .where(eq(users.id, user.id))
    .returning();

  const current = principal(verified, 'passkey', user.credentialId);

  await resource.db
    .update(authSchema.sessions)
    .set({ sess: { passport: { user: current } } })
    .where(eq(authSchema.sessions.sid, sid));

  return { sid, device, user: current };
}

async function proveReplacement(
  service: PasskeyReplacement,
  { sid, device, user }: Awaited<ReturnType<typeof replacementAccount>>,
) {
  const { operationId, assertion } = await service.start(sid, user, 'passkey', 'en');
  const { challengeId, options } = assertion!;
  const response = device.authenticate(options.challenge, origin, config.vaultRpId, { userId: user.id });

  const { expiresAt } = await service.prove(sid, user, operationId, { kind: 'passkey', challengeId, response });

  return { operationId, expiresAt, proof: { kind: 'passkey' as const, challengeId, response } };
}

async function stageReplacement(
  service: PasskeyReplacement,
  account: Awaited<ReturnType<typeof replacementAccount>>,
  includeTransports = true,
) {
  const { sid, user, device } = account;
  const { operationId, proof } = await proveReplacement(service, account);
  const creation = await service.registrationOptions(sid, user, operationId, []);

  expect(creation.options.excludeCredentials).toEqual([expect.objectContaining({ id: device.id })]);
  expect(creation.options.authenticatorSelection?.userVerification).toBe('required');

  const candidate = authenticator();
  const registration = candidate.register(creation.options.challenge, origin, config.vaultRpId);
  const assertion = await service.register(sid, user, operationId, creation.challengeId, {
    ...registration,
    response: {
      ...registration.response,
      transports: includeTransports ? registration.response.transports : undefined,
    },
  });

  return { operationId, proof, creation, registration, assertion, candidate };
}

it('replaces a passkey only after the Nive PIN scope is included', async () => {
  const service = authService(PasskeyReplacement, resource.db, config);
  const { user, device, sid } = await replacementAccount();
  const actor = { principal: user, sessionId: sid, productAware: true };
  const access = Access.vault(resource.db);
  const workspace = await access.startVault(actor, {}, niveVaultProduct);
  const { product, ...target } = workspace!;
  const keys = new KeyDevices(access);
  const signer = identity();
  const challenge = await keys.request(actor, target, domain, { deviceId: signer.id, keys: signer.keys });
  const body = await bootstrapBody(signer, prove(signer, challenge));

  await keys.bootstrap(actor, target, domain, body);

  const { operationId, assertion } = await service.start(sid, user, 'passkey', 'en');
  const { challengeId, options } = assertion!;
  const proof = device.authenticate(options.challenge, origin, config.vaultRpId, { userId: user.id });

  await expect(
    service.prove(sid, user, operationId, { kind: 'passkey', challengeId, response: proof }, true),
  ).resolves.toMatchObject({
    vaults: [expect.objectContaining({ ...target, generation: 1, words: false, product })],
  });

  await expect(service.checklist(sid, user, operationId, false)).rejects.toMatchObject({ status: 425 });

  const pinScope = { ...target, generation: 1 };

  await expect(service.registrationOptions(sid, user, operationId, [pinScope], true)).rejects.toMatchObject({
    code: 'vault_backup_required',
  });

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([device.id]);

  const creation = await service.registrationOptions(sid, user, operationId, [{ ...pinScope, product }], true);
  const candidate = authenticator();
  const registration = candidate.register(creation.options.challenge, origin, config.vaultRpId);
  const confirmation = await service.register(sid, user, operationId, creation.challengeId, registration);

  await service.commit(
    sid,
    user,
    operationId,
    {
      challengeId: confirmation.challengeId,
      response: candidate.authenticate(confirmation.options.challenge, origin, config.vaultRpId, { userId: user.id }),
    },
    true,
  );

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([candidate.id]);
});

it('keeps the old passkey until the candidate assertion, then only one concurrent change wins', async () => {
  const service = authService(PasskeyReplacement, resource.db, config);
  const account = await replacementAccount();
  const { user, device } = account;
  const peer = await session();

  await resource.db
    .update(credentials)
    .set({ label: 'Old device', labelIsCustom: true })
    .where(eq(credentials.credentialId, device.id));

  await resource.db
    .update(authSchema.sessions)
    .set({ sess: { passport: { user } } })
    .where(eq(authSchema.sessions.sid, peer));

  const first = await stageReplacement(service, account);
  const second = await stageReplacement(service, { ...account, sid: peer }, false);

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([device.id]);

  await expect(service.prove(account.sid, user, first.operationId, first.proof)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  await expect(service.registrationOptions(account.sid, user, first.operationId, [])).rejects.toMatchObject({
    code: 'verification_failed',
  });

  await expect(
    service.register(account.sid, user, first.operationId, first.creation.challengeId, first.registration),
  ).rejects.toMatchObject({ code: 'challenge_invalid' });

  const commit = (sid: string, step: typeof first) =>
    service.commit(sid, user, step.operationId, {
      challengeId: step.assertion.challengeId,
      response: step.candidate.authenticate(step.assertion.options.challenge, origin, config.vaultRpId, {
        userId: user.id,
      }),
    });
  const results = await Promise.allSettled([commit(account.sid, first), commit(peer, second)]);

  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
  const [active] = await resource.db
    .select()
    .from(credentials)
    .where(and(eq(credentials.userId, user.id), isNull(credentials.revokedAt)));

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([active.credentialId]);

  expect(active).toMatchObject({ label: 'Passkey', labelIsCustom: false });
  expect([first.candidate.id, second.candidate.id]).toContain(active.credentialId);
  const winner = active.credentialId === first.candidate.id ? first : second;
  const winnerSid = winner === first ? account.sid : peer;
  const loserSid = winner === first ? peer : account.sid;
  const [loser] = await resource.db.select().from(authSchema.sessions).where(eq(authSchema.sessions.sid, loserSid));

  expect(loser.revokedAt).toBeInstanceOf(Date);
  expect(loser.sess).toEqual({});

  await expect(commit(winnerSid, winner)).rejects.toMatchObject({ code: 'challenge_invalid' });
});

it('replaces a registration challenge without extending the proof window', async () => {
  const service = authService(PasskeyReplacement, resource.db, config);
  const account = await replacementAccount();
  const { sid, user, device } = account;
  const { operationId, expiresAt } = await proveReplacement(service, account);
  const previous = await service.registrationOptions(sid, user, operationId, []);
  const abandoned = authenticator().register(previous.options.challenge, origin, config.vaultRpId);
  const current = await service.registrationOptions(sid, user, operationId, []);
  const [flow] = await resource.db.select().from(flows).where(eq(flows.id, operationId));

  expect(flow.expiresAt.toISOString()).toBe(expiresAt);
  expect(current.challengeId).not.toBe(previous.challengeId);
  expect(current.options.challenge).not.toBe(previous.options.challenge);

  await expect(service.register(sid, user, operationId, previous.challengeId, abandoned)).rejects.toMatchObject({
    code: 'challenge_invalid',
  });

  const candidate = authenticator();
  const registration = candidate.register(current.options.challenge, origin, config.vaultRpId);
  const assertion = await service.register(sid, user, operationId, current.challengeId, registration);

  expect(assertion.options.allowCredentials).toEqual([expect.objectContaining({ id: candidate.id })]);
  expect(Date.parse(assertion.expiresAt)).toBeLessThanOrEqual(Date.parse(expiresAt));

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([device.id]);
});

it('keeps the old passkey after a foreign assertion, cancellation and expiry', async () => {
  const service = authService(PasskeyReplacement, resource.db, config);
  const account = await replacementAccount();
  const { user, sid, device } = account;
  const staged = await stageReplacement(service, account);
  const foreign = await replacementAccount();
  const response = foreign.device.authenticate(staged.assertion.options.challenge, origin, config.vaultRpId);

  await expect(
    service.commit(sid, user, staged.operationId, { challengeId: staged.assertion.challengeId, response }),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  await service.cancel(sid, user, staged.operationId);

  await expect(service.cancel(sid, user, staged.operationId)).rejects.toMatchObject({ code: 'verification_failed' });

  const { operationId } = await proveReplacement(service, account);

  await resource.db
    .update(flows)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(flows.id, operationId));

  await expect(service.registrationOptions(sid, user, operationId, [])).rejects.toMatchObject({
    code: 'verification_failed',
  });

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([device.id]);
});

it('uses email only with a password and accepts only an established authenticator', async () => {
  const totpKey = Buffer.alloc(32, 11).toString('base64url');
  const delivered = vi
    .fn<(_recipient: string, _purpose: string, code: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  const service = authService(PasskeyReplacement, resource.db, { ...config, totpKey }, [
    { provide: AuthMail, useValue: { code: delivered } },
  ]);
  const methods = authService(Methods, resource.db, { ...config, totpKey });
  const passkeyOnly = await replacementAccount();
  const [passkeyPerson] = await resource.db.select().from(users).where(eq(users.id, passkeyOnly.user.id));
  const passkeyMethods = await methods.overview(passkeyOnly.user, passkeyOnly.sid);

  expect(passkeyMethods.replacementProofs).toEqual({
    totp: false,
    email: false,
  });

  await expect(service.start(passkeyOnly.sid, passkeyOnly.user, 'email', 'en')).rejects.toMatchObject({
    code: 'replacement_email_unavailable',
  });

  const provider = randomUUID();

  await resource.db.insert(authSchema.federatedIdentities).values({
    id: provider,
    userId: passkeyOnly.user.id,
    issuer: 'https://accounts.google.com',
    subject: provider,
  });

  const google = principal(passkeyPerson, 'google', provider);

  await expect(service.start(passkeyOnly.sid, google, 'email', 'en')).rejects.toMatchObject({
    code: 'replacement_email_unavailable',
  });

  const { sid, user, device } = await replacementAccount();
  const [person] = await resource.db.select().from(users).where(eq(users.id, user.id));

  await resource.db.update(users).set({ passwordHash: 'synthetic-password-hash' }).where(eq(users.id, user.id));

  const password = principal(person, 'password');
  const emailed = await service.start(sid, password, 'email', 'en');

  await expect(
    service.prove(sid, password, emailed.operationId, { kind: 'totp', code: '123456' }),
  ).rejects.toMatchObject({ code: 'verification_failed' });

  await expect(service.registrationOptions(sid, password, emailed.operationId, [])).rejects.toMatchObject({
    code: 'verification_failed',
  });

  await expect(
    service.prove(sid, password, emailed.operationId, { kind: 'email', code: delivered.mock.calls[0][2] }),
  ).resolves.toMatchObject({ vaults: [] });

  await service.cancel(sid, password, emailed.operationId);

  const secret = totpSetup(person.email!).secret;
  const factor = randomUUID();

  const foreignSid = await session();

  await resource.db.insert(authSchema.totpEnrollments).values({
    id: factor,
    userId: user.id,
    sessionId: foreignSid,
    authVersion: user.version,
    encryptedSecret: encryptSecret(secret, totpKey),
    status: 'active',
    activatedAt: new Date(),
    expiresAt: new Date(Date.now() + 600_000),
  });

  await expect(service.start(sid, user, 'totp', 'en')).rejects.toMatchObject({ code: 'replacement_totp_unavailable' });

  const recent = await methods.overview(user, sid);

  expect(recent.replacementProofs).toEqual({ totp: false, email: true });

  await resource.db
    .update(authSchema.totpEnrollments)
    .set({ activatedAt: new Date(Date.now() - 25 * 60 * 60_000) })
    .where(eq(authSchema.totpEnrollments.id, factor));

  await expect(service.start(sid, user, 'totp', 'en', factor)).rejects.toMatchObject({
    code: 'replacement_totp_unavailable',
  });

  const withoutTotp = authService(Methods, resource.db, config);
  const enrolledHere = await methods.overview(user, sid, factor);
  const originalSession = await methods.overview(user, foreignSid);
  const established = await methods.overview(user, sid);
  const disabled = await withoutTotp.overview(user, sid);

  expect(enrolledHere.replacementProofs).toEqual({ totp: false, email: true });
  expect(originalSession.replacementProofs).toEqual({ totp: false, email: true });
  expect(established.replacementProofs).toEqual({ totp: true, email: false });
  expect(disabled.replacementProofs).toEqual({ totp: false, email: false });

  await expect(service.start(sid, user, 'email', 'en')).rejects.toMatchObject({ code: 'replacement_totp_required' });

  const totp = await service.start(sid, user, 'totp', 'en');

  const code = await generate({ secret });

  await expect(service.prove(sid, user, totp.operationId, { kind: 'totp', code })).resolves.toMatchObject({
    vaults: [],
  });

  await resource.db
    .update(authSchema.totpEnrollments)
    .set({ status: 'revoked' })
    .where(eq(authSchema.totpEnrollments.id, factor));

  await expect(service.registrationOptions(sid, user, totp.operationId, [])).rejects.toMatchObject({
    code: 'verification_failed',
  });

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([device.id]);
});

it('rejects a reserved candidate ID during registration and rolls back a collision during commit', async () => {
  const service = authService(PasskeyReplacement, resource.db, config);
  const account = await replacementAccount();
  const { sid, user, device } = account;
  const { operationId } = await proveReplacement(service, account);
  const creation = await service.registrationOptions(sid, user, operationId, []);

  await expect(
    service.register(
      sid,
      user,
      operationId,
      creation.challengeId,
      device.register(creation.options.challenge, origin, config.vaultRpId),
    ),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  const staged = await stageReplacement(service, account);
  const foreign = await replacementAccount();
  const [key] = await resource.db.select().from(credentials).where(eq(credentials.userId, foreign.user.id));

  await resource.db.update(credentials).set({ credentialId: staged.candidate.id }).where(eq(credentials.id, key.id));

  const response = staged.candidate.authenticate(staged.assertion.options.challenge, origin, config.vaultRpId);

  await expect(
    service.commit(sid, user, staged.operationId, { challengeId: staged.assertion.challengeId, response }),
  ).rejects.toMatchObject({ code: 'passkey_invalid' });

  await expect(passkeys.vaultCredentialIds(user)).resolves.toEqual([device.id]);
});

it('rejects a replaced credential binding and requires a live full browser session', async () => {
  const service = authService(PasskeyReplacement, resource.db, config);
  const account = await replacementAccount();
  const { sid, user } = account;
  const { operationId } = await proveReplacement(service, account);
  const [flow] = await resource.db.select().from(flows).where(eq(flows.id, operationId));

  await resource.db
    .update(flows)
    .set({ data: { replacement: { ...flow.data.replacement!, oldId: randomUUID() } } })
    .where(eq(flows.id, operationId));

  await expect(service.registrationOptions(sid, user, operationId, [])).rejects.toMatchObject({
    code: 'verification_failed',
  });

  const anonymousSid = await session();

  await expect(service.start(anonymousSid, user, 'passkey', 'en')).rejects.toMatchObject({
    code: 'authentication_required',
  });

  await resource.db
    .update(credentials)
    .set({ rpId: 'unrelated.example.test' })
    .where(eq(credentials.id, user.methodId!));

  await expect(service.start(sid, user, 'passkey', 'en')).rejects.toMatchObject({ code: 'replacement_unavailable' });
});
