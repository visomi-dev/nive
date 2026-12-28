import { authSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import type { Request } from 'express';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { changeIntent } from '../../src/auth/change-proof/contract';
import { changeOrigin } from '../../src/auth/change-proof/reference';

import {
  appOrigin,
  authOrigin,
  changeEmail,
  changeProofFixture,
  config,
  origin,
  verifier,
} from './support/change-proof';

const { credentials, flows, sessions, users } = authSchema;
const fixture = changeProofFixture();
const { account, consume, enroll, passkeyAccount, post } = fixture;
const password = changeIntent.parse({ action: 'add-password' });
const required = { code: 'change_proof_required' };

beforeAll(fixture.setup, 120000);
afterAll(fixture.close, 120000);

it('requires the application origin and a launch proof before opening a change ceremony', async () => {
  const browser = await passkeyAccount();
  const foreign = { ...browser, origin: authOrigin };
  const input = { intent: password, method: 'passkey', verifier: verifier() } as const;
  const permission = { code: 'permission_denied' };

  await expect(fixture.proof.methods(foreign, password)).rejects.toMatchObject(permission);

  await expect(fixture.proof.start(foreign, input, 'en')).rejects.toMatchObject(permission);

  const request = { get: (name: string) => (name === 'origin' ? origin : new URL(authOrigin).host) } as Request;

  expect(changeOrigin(request)).toBe('');

  const started = await fixture.proof.start(browser, input, 'en');

  await expect(fixture.proof.options(browser.sid, { operationId: started.operationId })).rejects.toMatchObject(
    required,
  );
});

async function assertion(browser: Awaited<ReturnType<typeof passkeyAccount>>, deadline?: Date) {
  const secret = verifier();
  const started = await fixture.proof.start(browser, { intent: password, method: 'passkey', verifier: secret }, 'en');
  const ref = { operationId: started.operationId, verifier: secret };

  if (deadline) {
    await fixture.resource.db.update(flows).set({ expiresAt: deadline }).where(eq(flows.id, ref.operationId));
  }

  const options = await fixture.proof.options(browser.sid, { launchRef: started.launchRef! });
  const response = browser.device.authenticate(options.options.challenge, origin, config.vaultRpId);
  const submit = () =>
    fixture.proof.assertion(browser.sid, {
      operationId: ref.operationId,
      challengeId: options.challengeId,
      response,
    });

  return { ref, submit };
}

it('rejects a missing or incorrect verifier and allows one consumption after proof', async () => {
  const browser = await passkeyAccount();
  const first = await assertion(browser);
  const second = await assertion(browser);

  await expect(consume(browser, first.ref, password)).rejects.toMatchObject(required);

  await first.submit();

  const missing = await post(browser.sid, appOrigin, 'verify', { operationId: first.ref.operationId });

  expect(missing.status).toBe(400);

  await expect(fixture.proof.verify(browser, { ...first.ref, verifier: second.ref.verifier })).rejects.toMatchObject(
    required,
  );

  const results = await Promise.allSettled([
    consume(browser, first.ref, password),
    consume(browser, first.ref, password),
  ]);

  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining(required) });

  await expect(consume(browser, second.ref, password)).rejects.toMatchObject(required);
});

it('limits readiness to the original operation deadline', async () => {
  const browser = await passkeyAccount();
  const deadline = new Date(Date.now() + 45_000);
  const { ref, submit } = await assertion(browser, deadline);
  const { expiresAt, returnTo } = await submit();

  expect(Date.parse(expiresAt)).toBe(deadline.getTime());
  expect(returnTo).toBe(`${origin}/app/en/security/password`);

  await fixture.resource.db
    .update(flows)
    .set({ expiresAt: new Date(0) })
    .where(eq(flows.id, ref.operationId));

  await expect(fixture.proof.verify(browser, ref)).rejects.toMatchObject(required);

  await expect(consume(browser, ref, password)).rejects.toMatchObject(required);
});

it('rechecks the credential, auth version and originating session before reporting proof readiness', async () => {
  const browser = await passkeyAccount();
  const { ref, submit } = await assertion(browser);

  await submit();

  const keyId = eq(credentials.id, browser.current.credentialId);
  const userId = eq(users.id, browser.user.id);

  await fixture.resource.db.update(credentials).set({ rpId: 'other.example.test' }).where(keyId);

  await expect(fixture.proof.verify(browser, ref)).rejects.toMatchObject(required);

  await fixture.resource.db.update(credentials).set({ rpId: config.vaultRpId }).where(keyId);

  await fixture.resource.db
    .update(users)
    .set({ authVersion: browser.user.authVersion + 1 })
    .where(userId);

  await expect(fixture.proof.verify(browser, ref)).rejects.toMatchObject(required);

  await fixture.resource.db.update(users).set({ authVersion: browser.user.authVersion }).where(userId);

  await fixture.resource.db
    .update(sessions)
    .set({ revokedAt: new Date(), expire: new Date(0), sess: {} })
    .where(eq(sessions.sid, browser.sid));

  await expect(fixture.proof.verify(browser, ref)).rejects.toMatchObject({ code: 'session_expired' });
});

it('advertises the same confirmation methods that start accepts', async () => {
  const browser = await account();
  const removeTotp = changeIntent.parse({ action: 'remove-totp' });

  const available = await post(browser.sid, appOrigin, 'methods', { intent: changeEmail });

  expect(available.status).toBe(200);
  expect(available.json()).toEqual({ methods: ['email'], waitingForAuthenticator: false, recoverPasskey: false });

  const foreign = await post(browser.sid, authOrigin, 'methods', { intent: changeEmail });

  expect(foreign.status).toBe(403);

  await enroll(browser.user, browser.sid, 0);

  await expect(fixture.proof.methods(browser, changeEmail)).resolves.toMatchObject({
    methods: [],
    waitingForAuthenticator: true,
  });

  await expect(fixture.proof.methods(browser, removeTotp)).resolves.toMatchObject({
    methods: ['email'],
    waitingForAuthenticator: true,
  });

  const key = await passkeyAccount();

  await expect(fixture.proof.methods(key, changeEmail)).resolves.toEqual({
    methods: ['passkey'],
    waitingForAuthenticator: false,
    recoverPasskey: true,
  });

  await enroll(key.user, key.sid, 0);

  await expect(fixture.proof.methods(key, changeEmail)).resolves.toMatchObject({
    methods: ['passkey'],
    recoverPasskey: false,
  });
});

it('describes the requested assistant approval on the Vault launch page', async () => {
  const browser = await passkeyAccount();
  const intent = changeIntent.parse({
    action: 'approve-device',
    target: { requestId: '11111111-1111-4111-8111-111111111111', kind: 'local-agent' },
  });
  const started = await fixture.proof.start(browser, { intent, method: 'passkey', verifier: verifier() }, 'es');
  const launchRef = started.launchRef!;
  const response = await post(browser.sid, origin, 'vault/launch', { launchRef });

  expect(response.status).toBe(200);
  expect(response.json()).toEqual({
    operationId: started.operationId,
    action: 'approve-device',
    kind: 'local-agent',
    returnTo: `${appOrigin}/app/es/security/devices/review`,
  });
});
