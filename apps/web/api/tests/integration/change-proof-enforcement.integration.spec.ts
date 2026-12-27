import { randomUUID } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { authenticator } from '@visomi-stack/dev-testing';
import { eq } from 'drizzle-orm';
import { generate } from 'otplib';
import { expect, it } from 'vitest';

import type { ChangeIntent } from '../../src/auth/change-proof/contract';
import { digest } from '../../src/auth/shared/secrets';
import { encryptSecret, totpSetup } from '../../src/auth/totp/secrets';

import { authenticationFixture } from './support/auth';

const f = authenticationFixture();
const required = { status: 400, data: { error: 'change_proof_required' } };

type Account = Awaited<ReturnType<typeof f.signup>>;
type Browser = Account['browser'];

async function sessionId(browser: Browser): Promise<string> {
  const { rows } = await f.pool.query("select sid from auth_sessions where sess->>'csrf' = $1", [browser.csrf]);

  return rows[0].sid;
}

async function alternateGoogle(account: Account, asPrincipal: boolean) {
  const id = randomUUID();

  await f.db.insert(authSchema.federatedIdentities).values({
    id,
    userId: account.userId,
    issuer: 'https://accounts.google.com',
    subject: randomUUID(),
  });

  if (asPrincipal) {
    await f.db.update(authSchema.users).set({ passwordHash: null }).where(eq(authSchema.users.id, account.userId));

    const sid = await sessionId(account.browser);

    await f.pool.query(
      "update auth_sessions set sess = jsonb_set(sess, '{passport,user}', (sess#>'{passport,user}') || jsonb_build_object('method','google','methodId',$1::text)) where sid = $2",
      [id, sid],
    );
  }

  return id;
}

async function addPasskey(account: Account) {
  const browser = account.browser;
  const device = authenticator();
  const started = await browser.call('POST', '/passkeys/change/start', {});
  const options = await browser.call('POST', '/passkeys/change/registration/options', {
    flowId: started.data.flowId,
    factor: { kind: 'email', code: f.lastCode(account.email) },
  });
  const registered = await browser.call('POST', '/passkeys/change/registration/verify', {
    challengeId: options.data.challengeId,
    response: device.register(options.data.options.challenge, f.origin, f.runtime.config.vaultRpId),
  });

  expect(registered.status).toBe(201);
  const [credential] = await f.db
    .select()
    .from(authSchema.credentials)
    .where(eq(authSchema.credentials.userId, account.userId));

  return credential.id;
}

async function oldAuthenticator(account: Account) {
  const proof = await f.prove(account.browser, { action: 'setup-totp' }, account.email);
  const setup = await account.browser.call('POST', '/totp/setup', { proof });
  const code = await generate({ secret: setup.data.secret });
  const confirmed = await account.browser.call('POST', '/totp/confirm', {
    enrollmentId: setup.data.enrollmentId,
    code,
  });

  expect(confirmed.status).toBe(200);

  await f.establishTotp(account.browser, setup.data.enrollmentId);

  return { secret: setup.data.secret as string, recoveryCode: confirmed.data.recoveryCodes[0] as string };
}

async function snapshot(account: Account) {
  const { rows } = await f.pool.query(
    `select
      (select to_jsonb(u) from auth_users u where id = $1) as account,
      (select jsonb_agg(c order by id) from auth_credentials c where user_id = $1) as passkeys,
      (select jsonb_agg(i order by id) from auth_federated_identities i where user_id = $1) as google,
      (select jsonb_agg(t order by id) from auth_totp_enrollments t where user_id = $1) as totp,
      (select jsonb_agg(r order by id) from auth_recovery_codes r where user_id = $1) as codes,
      (select jsonb_agg(f order by id) from auth_flows f where user_id = $1 and purpose <> 'account_change') as continuations,
      (select jsonb_agg(d order by id) from auth_device_approvals d where email = $2) as approvals`,
    [account.userId, account.email],
  );

  return rows[0];
}

const writes = [
  {
    action: 'change-email',
    route: '/email/change/request',
    method: 'POST',
    status: 202,
    event: 'insert',
    table: 'auth_flows',
  },
  {
    action: 'setup-totp',
    route: '/totp/setup',
    method: 'POST',
    status: 201,
    event: 'insert',
    table: 'auth_totp_enrollments',
  },
  {
    action: 'remove-totp',
    route: '/totp',
    method: 'DELETE',
    status: 200,
    event: 'update',
    table: 'auth_totp_enrollments',
  },
  {
    action: 'regenerate-recovery-codes',
    route: '/recovery-codes/regenerate',
    method: 'POST',
    status: 200,
    event: 'delete',
    table: 'auth_recovery_codes',
  },
  { action: 'add-password', route: '/password/add', method: 'POST', status: 200, event: 'update', table: 'auth_users' },
  {
    action: 'change-password',
    route: '/password/change',
    method: 'POST',
    status: 200,
    event: 'update',
    table: 'auth_users',
  },
  {
    action: 'remove-password',
    route: '/password/remove',
    method: 'POST',
    status: 204,
    event: 'update',
    table: 'auth_users',
  },
  { action: 'link-google', route: '/google/start', method: 'POST', status: 201, event: 'insert', table: 'auth_flows' },
  {
    action: 'unlink-google',
    route: '/google',
    method: 'DELETE',
    status: 200,
    event: 'update',
    table: 'auth_federated_identities',
  },
  {
    action: 'remove-passkey',
    route: '/vault/unlock-passkeys',
    method: 'DELETE',
    status: 204,
    event: 'update',
    table: 'auth_credentials',
  },
  {
    action: 'approve-device',
    route: '/device-approval/approve',
    method: 'POST',
    status: 204,
    event: 'update',
    table: 'auth_device_approvals',
  },
] as const;

async function prepare(action: (typeof writes)[number]['action'], account: Account, foreign: Account) {
  let suffix = '';
  const { email } = account;
  let body = {};
  let intent: ChangeIntent;
  let wrongTarget: ChangeIntent | undefined;
  let factor: Parameters<typeof f.prove>[2] = email;
  let foreignFactor: Parameters<typeof f.prove>[2] = foreign.email;

  switch (action) {
    case 'change-email': {
      const target = `${randomUUID()}@example.test`;

      intent = { action, target };
      wrongTarget = { action, target: `${randomUUID()}@example.test` };
      body = { email: target.toUpperCase() };
      break;
    }
    case 'unlink-google':
    case 'remove-passkey': {
      const target = await (action === 'unlink-google' ? alternateGoogle(account, false) : addPasskey(account));

      suffix = `/${target}`;
      intent = { action, target };
      wrongTarget = { action, target: randomUUID() };
      break;
    }
    case 'approve-device': {
      const requester = await f.client();
      const asked = await requester.call('POST', '/device-approval/request', { email, kind: 'local-agent' });
      const { requestId, userCode } = asked.data;

      intent = { action, target: { requestId, kind: 'local-agent' } };
      wrongTarget = { action, target: { requestId, kind: 'browser' } };
      body = { requestId, userCode };
      break;
    }
    default: {
      intent = { action };

      if (action === 'link-google') {
        body = { intent: 'link' };
      } else if (action === 'remove-totp' || action === 'regenerate-recovery-codes') {
        const totp = await oldAuthenticator(account);

        if (action === 'regenerate-recovery-codes') {
          factor = { totp: totp.secret };
          const foreignTotp = await oldAuthenticator(foreign);

          foreignFactor = { totp: foreignTotp.secret };
        }
      } else if (action === 'add-password' || action === 'remove-password') {
        await alternateGoogle(account, action === 'add-password');

        if (action === 'add-password') {
          body = { password: 'Synthetic replacement password!' };
        }
      } else if (action === 'change-password') {
        body = { password: 'Synthetic replacement password!' };
      }
    }
  }

  return { suffix, body, intent, wrongTarget, factor, foreignFactor };
}

it.each(writes)(
  'requires one bound proof and rolls back $action atomically',
  async ({ action, route, method, status, event, table }) => {
    const account = await f.signup();
    const foreign = await f.signup();
    const { browser, email } = account;
    const { suffix, body, intent, wrongTarget, factor, foreignFactor } = await prepare(action, account, foreign);
    const path = route + suffix;

    const otherAction = await f.prove(
      browser,
      { action: action === 'setup-totp' ? 'remove-totp' : 'setup-totp' },
      email,
    );
    const otherAccount = await f.prove(foreign.browser, intent, foreignFactor);
    const wrong = [undefined, otherAction, otherAccount];

    if (wrongTarget) {
      const wrongTargetProof = await f.prove(browser, wrongTarget, factor);

      wrong.push(wrongTargetProof);
    }

    const proof = await f.prove(browser, intent, factor);
    const before = await snapshot(account);

    for (const ref of wrong) {
      await expect(browser.call(method, path, { ...body, proof: ref })).resolves.toMatchObject(required);

      const unchanged = await snapshot(account);

      expect(unchanged).toEqual(before);
    }

    if (action === 'change-email') {
      // Exercise enough rejected writes to cross the normal address rate budget.
      await f.db.delete(authSchema.rateLimits);
    }

    const sid = await sessionId(browser);

    await f.pool.query(
      "update auth_sessions set sess = jsonb_set(sess, '{passport,user,authenticatedAt}', to_jsonb($1::bigint)) where sid = $2",
      [Date.now() - 360_000, sid],
    );

    const call = () => browser.call(method, path, { ...body, proof });

    await f.forceRollback(event, table, call);

    const rolledBack = await snapshot(account);

    expect(rolledBack).toEqual(before);
    const [retryable] = await f.db.select().from(authSchema.flows).where(eq(authSchema.flows.id, proof.operationId));

    expect(retryable.consumedAt).toBeNull();

    await expect(call()).resolves.toMatchObject({ status });

    const after = await snapshot(account);

    expect(after).not.toEqual(before);
    const replay = await call();

    expect(replay.status).toBeGreaterThanOrEqual(400);
    const afterReplay = await snapshot(account);

    expect(afterReplay).toEqual(after);
  },
  30000,
);

it('retries the new-address and authenticator confirmations after a rolled-back write', async () => {
  const { browser, email } = await f.signup();
  const destination = `${randomUUID()}@example.test`;
  const emailProof = await f.prove(browser, { action: 'change-email', target: destination }, email);
  const requested = await browser.call('POST', '/email/change/request', { email: destination, proof: emailProof });
  const verifyAddress = () =>
    browser.call('POST', '/email/change/verify', {
      flowId: requested.data.flowId,
      code: f.lastCode(destination),
    });

  await f.forceRollback('update', 'auth_users', verifyAddress);

  await expect(verifyAddress()).resolves.toMatchObject({ status: 200, data: { user: { email: destination } } });

  await expect(verifyAddress()).resolves.toMatchObject({ status: 400 });

  const totpProof = await f.prove(browser, { action: 'setup-totp' }, destination);
  const setup = await browser.call('POST', '/totp/setup', { proof: totpProof });
  const code = await generate({ secret: setup.data.secret });
  const confirmEnrollment = () =>
    browser.call('POST', '/totp/confirm', { enrollmentId: setup.data.enrollmentId, code });

  await f.forceRollback('update', 'auth_totp_enrollments', confirmEnrollment);

  await expect(confirmEnrollment()).resolves.toMatchObject({ status: 200, data: { recoveryCodes: expect.any(Array) } });

  await expect(confirmEnrollment()).resolves.toMatchObject({ status: 400 });
});

it('rejects an authorized enrollment if the authenticator it would replace changed', async () => {
  const account = await f.signup();
  const { browser, email, userId } = account;
  const proof = await f.prove(browser, { action: 'setup-totp' }, email);
  const setup = await browser.call('POST', '/totp/setup', { proof });
  const { secret } = totpSetup(email);
  const sid = await sessionId(browser);
  const { account: stored } = await snapshot(account);

  await f.db.insert(authSchema.totpEnrollments).values({
    id: randomUUID(),
    sessionId: sid,
    userId,
    authVersion: stored.auth_version,
    status: 'active',
    expiresAt: new Date(Date.now() + 60_000),
    activatedAt: new Date(),
    encryptedSecret: encryptSecret(secret, f.runtime.config.totpKey!),
  });

  const code = await generate({ secret: setup.data.secret });

  await expect(
    browser.call('POST', '/totp/confirm', {
      enrollmentId: setup.data.enrollmentId,
      code,
    }),
  ).resolves.toMatchObject(required);
});

it('rejects unauthorized email and TOTP continuations created before enforcement', async () => {
  const account = await f.signup();
  const { browser, email, userId } = account;
  const sid = await sessionId(browser);
  const before = await snapshot(account);
  const authVersion = before.account.auth_version;
  const emailFlow = randomUUID();
  const enrollmentId = randomUUID();
  const code = '123456';
  const target = `${randomUUID()}@example.test`;
  const { secret } = totpSetup(email);
  const expiresAt = new Date(Date.now() + 60_000);

  await f.db.insert(authSchema.flows).values({
    id: emailFlow,
    sessionId: sid,
    userId,
    authVersion,
    purpose: 'email_change',
    email: target,
    codeHash: digest(f.runtime.config.secret, emailFlow, code),
    expiresAt,
  });

  await f.db.insert(authSchema.totpEnrollments).values({
    id: enrollmentId,
    sessionId: sid,
    userId,
    authVersion,
    expiresAt,
    encryptedSecret: encryptSecret(secret, f.runtime.config.totpKey!),
  });

  const pending = await snapshot(account);
  const totp = await generate({ secret });

  await expect(browser.call('POST', '/email/change/verify', { flowId: emailFlow, code })).resolves.toMatchObject(
    required,
  );

  await expect(browser.call('POST', '/challenges/resend', { flowId: emailFlow })).resolves.toMatchObject(required);

  await expect(
    browser.call('POST', '/totp/confirm', {
      enrollmentId,
      code: totp,
    }),
  ).resolves.toMatchObject(required);

  const unchanged = await snapshot(account);

  expect(unchanged).toEqual(pending);
});

it.each(['browser', 'local-agent'] as const)('rejects pre-enforcement %s approval at redemption', async (kind) => {
  const account = await f.signup();
  const requester = await f.client();
  const request = await requester.call('POST', '/device-approval/request', { email: account.email, kind });
  const { requestId, userCode } = request.data;

  const approverSessionId = await sessionId(account.browser);
  const { account: stored } = await snapshot(account);

  await f.db
    .update(authSchema.deviceApprovals)
    .set({
      status: 'approved',
      userId: account.userId,
      approverSessionId,
      approver: {
        method: 'password',
        authenticatedAt: Date.now(),
        version: stored.auth_version,
      },
    })
    .where(eq(authSchema.deviceApprovals.id, requestId));

  await expect(requester.call('POST', '/device-approval/consume', { requestId, userCode })).resolves.toMatchObject({
    status: 400,
    data: { error: 'verification_failed' },
  });

  await expect(requester.call('GET', '/session')).resolves.toMatchObject({ data: { authenticated: false } });
});

it('requires the enrolled factor for password reset and recovery even in a fresh session', async () => {
  const account = await f.signup();
  const { browser, email } = account;
  const totp = await oldAuthenticator(account);

  const recovery = await browser.call('POST', '/recovery/request', { email });

  await expect(
    browser.call('POST', '/recovery/verify', {
      flowId: recovery.data.flowId,
      code: f.lastCode(email),
    }),
  ).resolves.toMatchObject({ status: 400 });

  const reset = await browser.call('POST', '/password/reset/request', { email });
  const input = { flowId: reset.data.flowId, code: f.lastCode(email), password: 'Synthetic reset password!' };
  const before = await snapshot(account);

  await expect(browser.call('POST', '/password/reset/complete', input)).resolves.toMatchObject({ status: 400 });

  const unchanged = await snapshot(account);

  expect(unchanged.account).toEqual(before.account);

  await expect(
    browser.call('POST', '/password/reset/complete', {
      ...input,
      factor: { kind: 'recovery_code', code: totp.recoveryCode },
    }),
  ).resolves.toMatchObject({ status: 204 });

  const after = await snapshot(account);

  expect(after.account.auth_version).toBe(before.account.auth_version + 1);
});
