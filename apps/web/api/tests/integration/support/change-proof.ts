import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';

import { authSchema, createDatabase } from '@visomi-stack/backend-db';
import { AuthMail } from '@visomi-stack/backend-shared';
import { authenticator } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { eq } from 'drizzle-orm';
import express from 'express';
import { expect, vi } from 'vitest';

import { createApp } from '../../../src/app';
import { changeIntent, type ChangeIntent } from '../../../src/auth/change-proof/contract';
import { ChangeProof } from '../../../src/auth/change-proof/service';
import { Passkeys } from '../../../src/auth/passkeys/service';
import { createAuthentication } from '../../../src/auth/runtime';
import { authConfig } from '../../../src/auth/shared/config';
import { principal, type Principal } from '../../../src/auth/shared/identity';
import { encryptSecret, totpSetup } from '../../../src/auth/totp/secrets';
import { authService } from '../../support/injection';

export const origin = 'https://vault.example.test';
export const appOrigin = origin;
export const authOrigin = 'https://auth.example.test';
export const config = authConfig({
  origin,
  secret: 'synthetic-session-secret-with-32-bytes',
  totpKey: randomBytes(32).toString('base64url'),
  googleClientId: 'synthetic-google-client',
  googleClientSecret: 'synthetic-google-secret',
});
const { federatedIdentities, sessions, totpEnrollments, users } = authSchema;
const mail = { code: vi.fn<AuthMail['code']>().mockResolvedValue(undefined) };

export const changeEmail = changeIntent.parse({ action: 'change-email', target: ' New@EXAMPLE.TEST ' });
export const verifier = () => randomBytes(32).toString('base64url');

export function changeProofFixture() {
  let postgres: Awaited<ReturnType<typeof testPostgres>>;
  let resource: ReturnType<typeof createDatabase>;
  let passkeys: Passkeys;
  let proof: ChangeProof;
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  let httpOrigin: string;

  async function setup() {
    const isolated = await testPostgres();

    postgres = isolated;
    resource = createDatabase(postgres.url);
    proof = authService(ChangeProof, resource.db, config, [{ provide: AuthMail, useValue: mail }]);
    passkeys = authService(Passkeys, resource.db, config);

    const auth = createAuthentication({ database: resource.db, pool: resource.pool, config });
    const app = express();

    app.use((req, _res, next) => {
      // Set up a synthetic authenticated caller; mutation gates still read the actual stored session.
      const sid = req.get('x-test-sid')!;

      resource.db
        .select()
        .from(sessions)
        .where(eq(sessions.sid, sid))
        .then(([row]) => {
          const stored = row?.sess as { passport?: { user?: Principal } } | undefined;

          Object.assign(req, {
            sessionID: sid,
            session: { ...stored, csrf: 'synthetic-csrf' },
            user: stored?.passport?.user,
            logIn: vi.fn(),
          });
          next();
        }, next);
    });
    // The route's initialization guard is supplied by this fixture instead of a signed cookie.
    app.use(createApp({ auth: { ...auth, requireInitialized: (_req, _res, next) => next() }, authMode: 'inherited' }));
    server = app.listen(0, '127.0.0.1');

    await once(server, 'listening');

    const address = server.address() as { port: number };

    httpOrigin = `http://127.0.0.1:${address.port}`;
  }

  async function close() {
    if (server) {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }

    await resource?.close();

    await postgres?.stop();
  }

  async function session(current?: Principal, totpEnrolled?: string) {
    const sid = randomUUID();

    await resource.db.insert(sessions).values({
      sid,
      expire: new Date(Date.now() + 600000),
      sess: { passport: current ? { user: current } : undefined, totpEnrolled },
    });

    return sid;
  }

  async function account(method: 'password' | 'google' = 'password') {
    const id = randomUUID();
    const [user] = await resource.db
      .insert(users)
      .values({
        id,
        email: `${id}@example.test`,
        emailVerifiedAt: new Date(),
        passwordHash: method === 'password' ? 'synthetic-password-hash' : undefined,
      })
      .returning();
    let provider: string | undefined;

    if (method === 'google') {
      provider = randomUUID();

      await resource.db.insert(federatedIdentities).values({
        id: provider,
        userId: id,
        issuer: 'https://accounts.google.com',
        subject: randomUUID(),
      });
    }

    const current = principal(user, method, provider);

    const sid = await session(current);

    return { user, current, sid, origin: appOrigin };
  }

  async function passkeyAccount() {
    const registrationSid = await session();
    const device = authenticator();
    const options = await passkeys.registrationOptions(registrationSid, undefined, `${randomUUID()}@example.test`);
    const response = device.register(options.options.challenge, origin, config.vaultRpId);
    const created = await passkeys.register(registrationSid, options.challengeId, response, {});
    const [user] = await resource.db
      .update(users)
      .set({ emailVerifiedAt: new Date() })
      .where(eq(users.id, created.id))
      .returning();
    const current = principal(user, 'passkey', created.credentialId);

    const sid = await session(current);

    return { current, user, device, sid, origin: appOrigin };
  }

  async function enroll(
    user: { id: string; email: string | null; authVersion: number },
    sid: string,
    ageHours: number,
  ) {
    const { secret } = totpSetup(user.email!);
    const id = randomUUID();

    await resource.db.insert(totpEnrollments).values({
      id,
      userId: user.id,
      sessionId: sid,
      authVersion: user.authVersion,
      status: 'active',
      activatedAt: new Date(Date.now() - ageHours * 3600000),
      encryptedSecret: encryptSecret(secret, config.totpKey!),
      lastStep: -1,
      expiresAt: new Date(),
    });

    return { id, secret };
  }

  async function emailProof(browser: Awaited<ReturnType<typeof account>>, intent: ChangeIntent = changeEmail) {
    const secret = verifier();
    const started = await proof.start(browser, { method: 'email', verifier: secret, intent }, 'en');
    const delivery = mail.code.mock.calls.at(-1);

    expect(delivery?.[0]).toBe(browser.user.email);
    expect(delivery?.[1]).toBe('reauth');

    return { ref: { operationId: started.operationId, verifier: secret }, code: delivery![2], started };
  }

  async function consume(
    browser: Awaited<ReturnType<typeof account>>,
    ref: { operationId: string; verifier: string },
    intent = changeEmail,
  ) {
    await resource.db.transaction((tx) => proof.consume(tx, browser, intent, ref));
  }

  async function post(sid: string, surface: string, path: string, body: object, sentOrigin = surface) {
    const payload = JSON.stringify(body);

    return new Promise<{ status: number; headers: Headers; json: () => unknown }>((resolve, reject) => {
      const outgoing = request(
        `${httpOrigin}/auth/change-proof/${path}`,
        {
          method: 'POST',
          headers: {
            host: new URL(surface).host,
            origin: sentOrigin,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'x-csrf-token': 'synthetic-csrf',
            'x-test-sid': sid,
          },
        },
        (incoming) => {
          incoming.setEncoding('utf8');
          let data = '';

          incoming.on('data', (chunk: string) => {
            data += chunk;
          });
          incoming.on('end', () => {
            const headers = new Headers();

            for (const [name, value] of Object.entries(incoming.headers)) {
              if (value !== undefined) {
                headers.set(name, String(value));
              }
            }
            resolve({ status: incoming.statusCode!, headers, json: () => JSON.parse(data) });
          });
          incoming.on('error', reject);
        },
      );

      outgoing.on('error', reject);
      outgoing.end(payload);
    });
  }

  return {
    setup,
    close,
    session,
    account,
    passkeyAccount,
    enroll,
    emailProof,
    consume,
    post,
    mail,
    get resource() {
      return resource;
    },
    get proof() {
      return proof;
    },
    get passkeys() {
      return passkeys;
    },
  };
}

export async function passkeyChangeAuthorization(
  proof: ChangeProof,
  browser: { sid: string; origin: string; current: Principal },
  device: ReturnType<typeof authenticator>,
  rpId: string,
  intent: ChangeIntent,
) {
  const secret = verifier();
  const started = await proof.start(browser, { method: 'passkey', verifier: secret, intent }, 'en');
  const options = await proof.options(browser.sid, { launchRef: started.launchRef! });

  await proof.assertion(browser.sid, {
    operationId: started.operationId,
    challengeId: options.challengeId,
    response: device.authenticate(options.options.challenge, browser.origin, rpId, { userId: browser.current.id }),
  });

  return { origin: browser.origin, proof: { operationId: started.operationId, verifier: secret } };
}
