import { authSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { changeIntent } from '../../src/auth/change-proof/contract';

import { appOrigin, changeProofFixture, config, origin, verifier } from './support/change-proof';

const { credentials, flows, sessions, users } = authSchema;
const fixture = changeProofFixture();
const { consume, passkeyAccount, post, session } = fixture;
const password = changeIntent.parse({ action: 'add-password' });
const required = { code: 'change_proof_required' };
const failed = { code: 'verification_failed' };

beforeAll(fixture.setup, 120000);
afterAll(fixture.close, 120000);

async function crossHostAssertion(browser: Awaited<ReturnType<typeof passkeyAccount>>, sid: string, deadline?: Date) {
  const secret = verifier();
  const started = await fixture.proof.start(browser, { intent: password, method: 'passkey', verifier: secret }, 'en');
  const ref = { operationId: started.operationId, verifier: secret };

  if (deadline) {
    await fixture.resource.db.update(flows).set({ expiresAt: deadline }).where(eq(flows.id, ref.operationId));
  }

  const options = await fixture.proof.options(sid, { launchRef: new URL(started.launchUrl!).hash.slice(1) });
  const response = browser.device.authenticate(options.options.challenge, origin, config.vaultRpId);
  const result = await fixture.proof.assertion(sid, {
    operationId: ref.operationId,
    challengeId: options.challengeId,
    response,
  });

  return { ref, completion: new URL(result.returnTo).hash.slice(1), expiresAt: Date.parse(result.expiresAt) };
}

async function storedOperation(id: string) {
  const [row] = await fixture.resource.db.select().from(flows).where(eq(flows.id, id));

  return row;
}

it('rejects completion without the verifier and completion issued for another operation, then allows one redemption', async () => {
  const browser = await passkeyAccount();
  const sid = await session(browser.current);
  const first = await crossHostAssertion(browser, sid);

  expect(first.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
  const row = await storedOperation(first.ref.operationId);

  expect(row.data.changeProof?.proven).toBeUndefined();
  expect(row.data.changeProof?.completion?.expiresAt).toBe(first.expiresAt);
  expect(JSON.stringify(row)).not.toContain(first.completion);

  const second = await crossHostAssertion(browser, sid);
  const missing = await post(browser.sid, appOrigin, 'verify', {
    operationId: first.ref.operationId,
    completion: first.completion,
  });

  expect(missing.status).toBe(400);

  await expect(
    fixture.proof.verify(browser, { ...first.ref, verifier: verifier(), completion: first.completion }),
  ).rejects.toMatchObject(required);

  await expect(fixture.proof.verify(browser, { ...first.ref, completion: second.completion })).rejects.toMatchObject(
    failed,
  );

  await expect(consume(browser, first.ref, password)).rejects.toMatchObject(required);

  const submit = () => fixture.proof.verify(browser, { ...first.ref, completion: first.completion });
  const results = await Promise.allSettled([submit(), submit()]);

  expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining(required) });
  const proven = await storedOperation(first.ref.operationId);

  expect(proven.data.changeProof?.proven).toBe(true);
  expect(proven.data.changeProof?.completion).toBeUndefined();

  await consume(browser, first.ref, password);

  await expect(consume(browser, second.ref, password)).rejects.toMatchObject(required);
});

it('limits completion to the original operation deadline and rejects an expired fragment', async () => {
  const browser = await passkeyAccount();
  const sid = await session();
  const deadline = new Date(Date.now() + 45_000);
  const { ref, completion, expiresAt } = await crossHostAssertion(browser, sid, deadline);

  expect(expiresAt).toBe(deadline.getTime());
  const row = await storedOperation(ref.operationId);
  const state = row.data.changeProof!;

  await fixture.resource.db
    .update(flows)
    .set({
      data: { changeProof: { ...state, completion: { ...state.completion!, expiresAt: 0 } } },
    })
    .where(eq(flows.id, ref.operationId));

  await expect(fixture.proof.verify(browser, { ...ref, completion })).rejects.toMatchObject(required);

  await expect(consume(browser, ref, password)).rejects.toMatchObject(required);
});

it('charges incorrect completion attempts to the same five-attempt budget as the assertion', async () => {
  const browser = await passkeyAccount();
  const sid = await session();
  const { ref, completion } = await crossHostAssertion(browser, sid);
  const wrong = verifier();

  for (let attempt = 0; attempt < 4; attempt++) {
    await expect(fixture.proof.verify(browser, { ...ref, completion: wrong })).rejects.toMatchObject(failed);
  }

  await expect(fixture.proof.verify(browser, { ...ref, completion })).rejects.toMatchObject(failed);

  await expect(consume(browser, ref, password)).rejects.toMatchObject(required);

  const row = await storedOperation(ref.operationId);

  expect(row.attempts).toBe(5);
  expect(row.data.changeProof?.proven).toBeUndefined();
});

it('rechecks the asserted credential, auth version and originating session at completion', async () => {
  const browser = await passkeyAccount();
  const sid = await session();
  const { ref, completion } = await crossHostAssertion(browser, sid);
  const keyId = eq(credentials.id, browser.current.credentialId);
  const userId = eq(users.id, browser.user.id);

  await fixture.resource.db.update(credentials).set({ rpId: 'other.example.test' }).where(keyId);

  await expect(fixture.proof.verify(browser, { ...ref, completion })).rejects.toMatchObject(required);

  await fixture.resource.db.update(credentials).set({ rpId: config.vaultRpId }).where(keyId);

  await fixture.resource.db
    .update(users)
    .set({ authVersion: browser.user.authVersion + 1 })
    .where(userId);

  await expect(fixture.proof.verify(browser, { ...ref, completion })).rejects.toMatchObject(required);

  await fixture.resource.db.update(users).set({ authVersion: browser.user.authVersion }).where(userId);

  await fixture.resource.db
    .update(sessions)
    .set({ revokedAt: new Date(), expire: new Date(0), sess: {} })
    .where(eq(sessions.sid, browser.sid));

  await expect(fixture.proof.verify(browser, { ...ref, completion })).rejects.toMatchObject({
    code: 'session_expired',
  });
});

it('directly proves the Vault-local operation on the same session', async () => {
  const account = await passkeyAccount();
  const browser = { ...account, origin };
  const intent = changeIntent.parse({ action: 'remove-passkey', target: browser.current.credentialId });
  const secret = verifier();
  const started = await fixture.proof.start(browser, { intent, method: 'passkey', verifier: secret }, 'en');
  const ref = { operationId: started.operationId, verifier: secret };
  const options = await fixture.proof.options(browser.sid, { launchRef: started.launchRef! });
  const assertion = browser.device.authenticate(options.options.challenge, origin, config.vaultRpId);
  const result = await fixture.proof.assertion(browser.sid, {
    operationId: ref.operationId,
    challengeId: options.challengeId,
    response: assertion,
  });

  expect(result.returnTo).toBe(`${origin}/en/vault/passkeys`);

  await expect(fixture.proof.verify(browser, { ...ref, completion: verifier() })).rejects.toMatchObject(required);

  await expect(fixture.proof.verify(browser, ref)).resolves.toEqual({ expiresAt: result.expiresAt });

  await consume(browser, ref, intent);
});
