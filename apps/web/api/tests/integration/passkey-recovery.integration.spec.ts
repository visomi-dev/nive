import { randomUUID } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { authenticator } from '@visomi-stack/dev-testing';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { generate } from 'otplib';
import { expect, it } from 'vitest';

import { digest } from '../../src/auth/shared/secrets';
import { encryptSecret, totpSetup } from '../../src/auth/totp/secrets';
import { vaultApiContracts } from '../../src/db/router';
import { apiOperationContracts } from '../../src/openapi';

import {
  account,
  appOrigin,
  authOrigin,
  browser,
  codeFor,
  config,
  failed,
  invalid,
  mailState,
  offServer,
  origin,
  prove,
  recovery,
  replacement,
  requestCode,
  resource,
  sent,
  serve,
  stage,
  start,
  type Account,
  type Browser,
} from './support/passkey-recovery';

const { credentials, federatedIdentities, flows, rateLimits, recoveryCodes, sessions, totpEnrollments, users } =
  authSchema;
const resumePath = `/auth${recovery.resume.path}`;
const resumeHeaders = { 'x-passkey-recovery': 'resume', 'x-csrf-token': '' };

it('rotates twice, denies all other API routes and swaps only after the new assertion', async () => {
  const previous = await account();
  const client = await browser();
  const before = { cookie: client.cookie, csrf: client.csrf };
  const { proof, operationId } = await prove(client, previous);

  expect(client.cookie).not.toBe(before.cookie);
  expect(client.csrf).not.toBe(before.csrf);

  await expect(
    client.call('POST', `/auth${recovery.verify.path}`, proof, {
      cookie: before.cookie,
      'x-csrf-token': before.csrf,
    }),
  ).resolves.toMatchObject({ status: 403 });

  await expect(client.post(replacement.checklist.path, { operationId })).resolves.toMatchObject({
    status: 200,
    body: { vaults: [] },
  });

  await expect(client.post(replacement.checklist.path, { operationId: randomUUID() })).resolves.toEqual(invalid);

  const allowed = new Set(
    [replacement.checklist, replacement.options, replacement.verify, replacement.commit, replacement.cancel].map(
      ({ path }) => `/auth${path}`,
    ),
  );
  const denied = [
    ...apiOperationContracts(vaultApiContracts),
    ...[replacement.start, replacement.proof].map(({ path }) => ({ method: 'post', path: `/auth${path}` })),
    ...['step-up', 'issue', 'exchange'].map((step) => ({ method: 'post', path: `/auth/handoff/${step}` })),
    { method: 'get', path: '/vault/agent/status' },
    ...['request', 'status', 'cancel', 'consume'].map((step) => ({
      method: 'post',
      path: `/vault/agent/device-approval/${step}`,
    })),
  ].filter(({ path }) => !allowed.has(path));

  for (const { method, path } of denied) {
    const concrete = path.replaceAll(/[:{][\w-]+\}?/g, randomUUID());
    const actual = await client.call(method.toUpperCase(), concrete, method === 'get' ? undefined : {});

    expect(actual, `${method} ${path}`).toEqual({ status: 403, body: { error: 'permission_denied' } });
  }

  const pinScopes = [{ tenantId: randomUUID(), scopeId: randomUUID(), generation: 1 }];

  await expect(client.post(replacement.options.path, { operationId, pinScopes })).resolves.toMatchObject({
    status: 403,
  });

  const commit = await stage(client, operationId, previous);

  await expect(previous.owner.call('GET', '/auth/session')).resolves.toMatchObject({ body: { access: 'full' } });

  const restricted = client.cookie;
  const done = await client.post(replacement.commit.path, commit);

  expect(done).toMatchObject({ status: 200, body: { access: 'full', method: 'passkey' } });
  expect(client.cookie).not.toBe(restricted);

  await expect(previous.owner.call('GET', '/auth/session')).resolves.toMatchObject({ body: { access: 'anonymous' } });

  const active = await resource.db
    .select()
    .from(credentials)
    .where(and(eq(credentials.userId, previous.id), isNull(credentials.revokedAt)));

  expect(active.map(({ credentialId }) => credentialId)).toEqual([commit.response.id]);
  const pending = await resource.db
    .select()
    .from(flows)
    .where(and(eq(flows.userId, previous.id), isNull(flows.consumedAt)));

  expect(pending).toHaveLength(0);
  expect(sent.filter((mail) => mail.to === previous.email).map(({ subject }) => subject)).toEqual([
    'Your Nive code',
    'Recover your account',
    'Account recovery was approved',
    'You replaced your passkey',
  ]);
  expect(sent.filter((mail) => mail.to === previous.email).every(({ html }) => !/<a\b/i.test(html))).toBe(true);
});

it('keeps requests uniform, limits delivery, and rejects resend, expiry, wrong session and a sixth guess', async () => {
  const eligible = await account();
  const ineligible = await account();
  const client = await browser();
  const other = await browser();

  await resource.db.update(users).set({ passwordHash: 'synthetic-password-hash' }).where(eq(users.id, ineligible.id));

  const before = sent.length;
  const unknown = await start(other, `${randomUUID()}@example.test`);
  const refused = await start(client, ineligible.email);
  const proof = await requestCode(client, eligible);

  expect(sent.length).toBe(before + 1);
  const cooldown = await start(client, eligible.email.toUpperCase());

  expect(sent.length).toBe(before + 1);

  await expect(client.post('/challenges/resend', { flowId: proof.flowId })).resolves.toEqual(invalid);

  await expect(other.post(recovery.verify.path, proof)).resolves.toEqual(invalid);

  const wrong = proof.code === '000000' ? '000001' : '000000';

  for (const flowId of [refused, cooldown]) {
    await expect(client.post(recovery.verify.path, { flowId, code: wrong })).resolves.toEqual(invalid);
  }

  await resource.db
    .update(flows)
    .set({ codeHash: digest(config.secret, unknown, wrong) })
    .where(eq(flows.id, unknown));

  await expect(other.post(recovery.verify.path, { flowId: unknown, code: wrong })).resolves.toEqual(invalid);

  for (let attempt = 0; attempt < 5; attempt++) {
    await expect(client.post(recovery.verify.path, { ...proof, code: wrong })).resolves.toEqual(invalid);
  }

  await expect(client.post(recovery.verify.path, proof)).resolves.toEqual(invalid);

  const minute = digest(config.secret, 'limit:passkey-recovery-minute', eligible.email);

  for (let attempt = 0; attempt < 4; attempt++) {
    await resource.db
      .update(rateLimits)
      .set({ expiresAt: new Date(0) })
      .where(eq(rateLimits.key, minute));

    await requestCode(client, eligible);
  }

  const sentBeforeLimit = sent.length;

  await resource.db
    .update(rateLimits)
    .set({ expiresAt: new Date(0) })
    .where(eq(rateLimits.key, minute));

  await start(client, eligible.email);

  expect(sent.length).toBe(sentBeforeLimit);

  const expiringAccount = await account();
  const expires = await requestCode(client, expiringAccount);

  await resource.db
    .update(flows)
    .set({ expiresAt: new Date(Date.now() - 1) })
    .where(eq(flows.id, expires.flowId));

  await expect(client.post(recovery.verify.path, expires)).resolves.toEqual(invalid);
});

async function addFactor({ id, owner }: Account, age: number) {
  const [session] = await resource.db
    .select()
    .from(sessions)
    .where(eq(sessions.sid, sessionId(owner)));
  const seed = totpSetup('synthetic@example.test').secret;

  await resource.db.insert(totpEnrollments).values({
    id: randomUUID(),
    userId: id,
    sessionId: session.sid,
    status: 'active',
    authVersion: 1,
    encryptedSecret: encryptSecret(seed, config.totpKey!),
    activatedAt: new Date(Date.now() - age),
    expiresAt: new Date(Date.now() + 600_000),
  });

  return seed;
}

function sessionId(client: Browser) {
  const signed = decodeURIComponent(client.cookie.split('=').slice(1).join('='));

  return signed.slice(2, signed.indexOf('.'));
}

it.each(['totp', 'recovery_code', 'recent'] as const)('applies authenticator requirements for %s', async (kind) => {
  const owner = await account();
  const client = await browser();
  const seed = await addFactor(owner, kind === 'recent' ? 60_000 : 25 * 60 * 60_000);
  const proof = await requestCode(client, owner);
  const recoveryCode = 'SYNTHETICRECOVERYCODE';

  await expect(client.post(recovery.verify.path, proof)).resolves.toEqual(invalid);

  if (kind === 'recovery_code') {
    await resource.db.insert(recoveryCodes).values({
      id: randomUUID(),
      userId: owner.id,
      codeHash: digest(config.secret, `backup:${owner.id}`, recoveryCode),
    });
  }

  const totp = await generate({ secret: seed });
  const factor = kind === 'recovery_code' ? { kind, code: recoveryCode } : { kind: 'totp', code: totp };
  const verified = await client.post(recovery.verify.path, { ...proof, factor });

  if (kind === 'recent') {
    expect(verified).toEqual(invalid);

    return;
  }

  expect(verified.status).toBe(200);

  await expect(client.post(replacement.cancel.path, { operationId: verified.body.operationId })).resolves.toMatchObject(
    {
      status: 204,
    },
  );

  await expect(client.call('GET', '/auth/session')).resolves.toMatchObject({ body: { access: 'anonymous' } });

  if (kind !== 'recovery_code') {
    return;
  }

  const [consumed] = await resource.db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, owner.id));

  expect(consumed.usedAt).toBeInstanceOf(Date);

  await expect(client.post(recovery.verify.path, { ...proof, factor })).resolves.toEqual(invalid);
});

const changes = {
  email: async ({ id }: Account) => {
    await resource.db
      .update(users)
      .set({ email: `${randomUUID()}@example.test` })
      .where(eq(users.id, id));
  },
  unverified: async ({ id }: Account) => {
    await resource.db.update(users).set({ emailVerifiedAt: null }).where(eq(users.id, id));
  },
  version: async ({ id }: Account) => {
    await resource.db
      .update(users)
      .set({ authVersion: sql`${users.authVersion} + 1` })
      .where(eq(users.id, id));
  },
  credential: async ({ id }: Account) => {
    const [current] = await resource.db.select().from(credentials).where(eq(credentials.userId, id));

    await resource.db.update(credentials).set({ revokedAt: new Date() }).where(eq(credentials.id, current.id));

    await resource.db.insert(credentials).values({
      ...current,
      id: randomUUID(),
      credentialId: authenticator().id,
      revokedAt: null,
    });
  },
  revoked: async ({ id }: Account) => {
    await resource.db.update(credentials).set({ revokedAt: new Date() }).where(eq(credentials.userId, id));
  },
  password: async ({ id }: Account) => {
    await resource.db.update(users).set({ passwordHash: 'synthetic-password-hash' }).where(eq(users.id, id));
  },
  google: async ({ id }: Account) => {
    await resource.db.insert(federatedIdentities).values({
      id: randomUUID(),
      userId: id,
      issuer: 'https://accounts.google.com',
      subject: randomUUID(),
    });
  },
  authenticator: async (owner: Account) => {
    await addFactor(owner, 0);
  },
};

for (const [name, change] of Object.entries(changes)) {
  it(`rejects a changed ${name} between request and verification and between staging and commit`, async () => {
    const previous = await account();
    const client = await browser();
    const proof = await requestCode(client, previous);

    await change(previous);

    await expect(client.post(recovery.verify.path, proof)).resolves.toEqual(invalid);

    const next = await account();
    const { operationId } = await prove(client, next);
    const commit = await stage(client, operationId, next);

    await change(next);

    const rejected = await client.post(replacement.commit.path, commit);

    expect([400, 401, 409]).toContain(rejected.status);
    const candidate = await resource.db
      .select()
      .from(credentials)
      .where(eq(credentials.credentialId, commit.response.id));

    expect(candidate).toHaveLength(0);
  });
}

it.each(['recovery', 'normal'] as const)('only one concurrent swap wins against %s replacement', async (peer) => {
  const owner = await account();
  const client = await browser();
  const { operationId } = await prove(client, owner);
  const extraBrowser = peer === 'normal' ? owner.owner : browser();
  const rival = await extraBrowser;
  let rivalOperation: string;

  if (peer === 'normal') {
    const started = await rival.post(replacement.start.path, { proof: 'passkey' });

    expect(started.status).toBe(200);
    rivalOperation = started.body.operationId;
    const { challengeId, options } = started.body.assertion;
    const proof = {
      kind: 'passkey',
      challengeId,
      response: owner.device.authenticate(options.challenge, origin, config.vaultRpId, { userId: owner.id }),
    };

    await expect(rival.post(replacement.proof.path, { operationId: rivalOperation, proof })).resolves.toMatchObject({
      status: 200,
    });
  } else {
    const key = digest(config.secret, 'limit:passkey-recovery-minute', owner.email);

    await resource.db
      .update(rateLimits)
      .set({ expiresAt: new Date(0) })
      .where(eq(rateLimits.key, key));

    const rivalProof = await prove(rival, owner);

    rivalOperation = rivalProof.operationId;
  }

  const first = await stage(client, operationId, owner);
  const second = await stage(rival, rivalOperation, owner);
  const results = await Promise.all([
    client.post(replacement.commit.path, first),
    rival.post(replacement.commit.path, second),
  ]);

  expect(results.filter(({ status }) => status === 200)).toHaveLength(1);
  const active = await resource.db
    .select()
    .from(credentials)
    .where(and(eq(credentials.userId, owner.id), isNull(credentials.revokedAt)));

  expect(active).toHaveLength(1);
  expect(active[0].credentialId).toBe(results[0].status === 200 ? first.response.id : second.response.id);
});

it('fails closed for the wrong origin, host, RP or switch mode', async () => {
  const owner = await account();
  const off = await browser(origin, offServer);
  const other = await browser(appOrigin);
  const client = await browser();

  await expect(off.post(recovery.request.path, { email: owner.email })).resolves.toMatchObject({ status: 404 });

  await expect(off.post(recovery.verify.path, {})).resolves.toMatchObject({ status: 404 });

  await expect(off.call('POST', resumePath, undefined, resumeHeaders)).resolves.toMatchObject({ status: 404 });

  await expect(off.post(replacement.checklist.path, {})).resolves.toMatchObject({ status: 404 });

  await expect(other.post(recovery.request.path, { email: owner.email })).resolves.toMatchObject({ status: 403 });

  await expect(
    client.call('POST', `/auth${recovery.request.path}`, { email: owner.email }, { origin: appOrigin }),
  ).resolves.toMatchObject({ status: 403 });

  const { operationId } = await prove(client, owner);

  await expect(
    off.call(
      'POST',
      `/auth${replacement.options.path}`,
      { operationId, pinScopes: [] },
      {
        cookie: client.cookie,
        'x-csrf-token': client.csrf,
      },
    ),
  ).resolves.toEqual(invalid);

  const creation = await client.post(replacement.options.path, { operationId, pinScopes: [] });
  const rogue = authenticator();

  await expect(
    client.post(replacement.verify.path, {
      operationId,
      challengeId: creation.body.challengeId,
      response: rogue.register(creation.body.options.challenge, origin, config.rpId),
    }),
  ).resolves.toMatchObject({ status: 400 });

  await expect(owner.owner.call('GET', '/auth/session')).resolves.toMatchObject({ body: { access: 'full' } });
});

it('keeps mail failures out of the public response and out of the swap transaction', async () => {
  const owner = await account();
  const client = await browser();

  mailState.fail = true;

  try {
    await start(client, owner.email);

    await expect.poll(() => failed.includes('Recover your account')).toBe(true);
  } finally {
    mailState.fail = false;
  }

  const key = digest(config.secret, 'limit:passkey-recovery-minute', owner.email);

  await resource.db
    .update(rateLimits)
    .set({ expiresAt: new Date(0) })
    .where(eq(rateLimits.key, key));

  const proof = await requestCode(client, owner);

  mailState.fail = true;

  try {
    const verified = await client.post(recovery.verify.path, proof);

    expect(verified.status).toBe(200);
    const commit = await stage(client, verified.body.operationId, owner);

    await expect(client.post(replacement.commit.path, commit)).resolves.toMatchObject({ status: 200 });

    expect(failed).toContain('Account recovery was approved');
    expect(failed).toContain('You replaced your passkey');
  } finally {
    mailState.fail = false;
  }
});

it('blocks the legacy email downgrade at request, verification and outstanding enrollment', async () => {
  const owner = await account();
  const client = await browser(authOrigin);
  const off = await browser(authOrigin, offServer);
  const before = sent.length;

  await expect(client.post('/recovery/request', { email: owner.email })).resolves.toMatchObject({ status: 202 });

  await expect(client.post('/recovery/request', { email: `${randomUUID()}@example.test` })).resolves.toMatchObject({
    status: 202,
  });

  expect(sent).toHaveLength(before);

  const issued = await off.post('/recovery/request', { email: owner.email });
  const code = await codeFor(owner.email);
  const proof = { flowId: issued.body.flowId, code };
  const forwarded = (path: string, body: unknown) =>
    client.call('POST', `/auth${path}`, body, {
      cookie: off.cookie,
      'x-csrf-token': off.csrf,
    });

  expect(issued.status).toBe(202);

  await expect(forwarded('/recovery/verify', proof)).resolves.toEqual(invalid);

  await expect(off.post('/recovery/verify', proof)).resolves.toMatchObject({ status: 200 });

  await expect(forwarded('/recovery/password', { password: 'Synthetic password 42!' })).resolves.toEqual(invalid);

  const password = 'Synthetic password 42!';
  const staged = await off.post('/recovery/password', { password });

  expect(staged.status).toBe(202);
  const stagedCode = await codeFor(owner.email);

  await expect(
    forwarded('/recovery/password/complete', {
      flowId: staged.body.flowId,
      password,
      factor: { kind: 'email', code: stagedCode },
    }),
  ).resolves.toEqual(invalid);

  const [unchanged] = await resource.db.select().from(users).where(eq(users.id, owner.id));

  expect(unchanged.passwordHash).toBeNull();
});

it.each(['password', 'google'] as const)('preserves legacy email recovery for an account with %s', async (method) => {
  const owner = await account();
  const legacy = await browser(authOrigin);
  const changed = changes[method];

  await changed(owner);

  const issued = await legacy.post('/recovery/request', { email: owner.email });

  expect(issued.status).toBe(202);
  const code = await codeFor(owner.email);
  const proof = { flowId: issued.body.flowId, code };

  await expect(legacy.post('/recovery/verify', proof)).resolves.toMatchObject({
    status: 200,
    body: { access: 'recovery' },
  });
});

it('denies ordinary routes after the grant expires and cannot extend the operation', async () => {
  const owner = await account();
  const client = await browser();
  const { operationId } = await prove(client, owner);

  await resource.db
    .update(flows)
    .set({ expiresAt: new Date(0) })
    .where(eq(flows.id, operationId));

  await expect(client.call('GET', '/auth/session')).resolves.toMatchObject({ status: 403 });

  await expect(client.post(replacement.checklist.path, { operationId })).resolves.toMatchObject({ status: 401 });

  await expect(client.call('POST', resumePath, undefined, resumeHeaders)).resolves.toMatchObject({ status: 204 });

  await expect(client.call('GET', '/auth/session')).resolves.toMatchObject({ body: { access: 'anonymous' } });
});

it.each(['vault', 'auth'] as const)(
  'documents the enabled endpoints on the %s surface only when applicable',
  async (surface) => {
    const instance = await serve('on', surface);

    try {
      const client = await browser(surface === 'vault' ? origin : authOrigin, instance);
      const doc = await client.call('GET', '/openapi.json');

      expect(doc.status).toBe(200);
      expect(Boolean(doc.body.paths[`/auth${recovery.request.path}`])).toBe(surface === 'vault');
    } finally {
      await new Promise<void>((resolve) => instance.close(() => resolve()));
    }
  },
);

it('blocks legacy recovery when Google is linked but disabled on the server', async () => {
  const owner = await account();

  await changes.google(owner);

  const instance = await serve('on', 'auth', false);

  try {
    const client = await browser(authOrigin, instance);
    const before = sent.length;

    await expect(client.post('/recovery/request', { email: owner.email })).resolves.toMatchObject({ status: 202 });

    expect(sent).toHaveLength(before);
  } finally {
    await new Promise<void>((resolve) => instance.close(() => resolve()));
  }
});

it('preserves independently approved browser enrollment for a combined passkey account', async () => {
  const previous = await account();
  const client = await browser(authOrigin);
  const issued = await client.post('/device-approval/request', { email: previous.email });

  expect(issued.status).toBe(201);

  const { requestId, userCode } = issued.body;

  await expect(previous.owner.post('/device-approval/approve', { requestId, userCode })).resolves.toMatchObject({
    status: 204,
  });

  await expect(client.post('/device-approval/consume', { requestId, userCode })).resolves.toMatchObject({
    status: 200,
    body: { access: 'enrollment' },
  });

  const password = 'Synthetic approved enrollment 42!';

  await expect(client.post('/recovery/password', { password })).resolves.toMatchObject({ status: 202 });
});
