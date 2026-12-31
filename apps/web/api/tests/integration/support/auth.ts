import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';

import { authSchema, createDatabase } from '@visomi-stack/backend-db';
import type { authenticator } from '@visomi-stack/dev-testing';
import { eq } from 'drizzle-orm';
import { generate } from 'otplib';
import type { MailTransport } from '@visomi-stack/backend-shared';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { beforeAll, afterAll, beforeEach, expect } from 'vitest';

import type { ChangeIntent } from '../../../src/auth/change-proof/contract';
import { createApp, createAuthentication, authConfig, type AppOptions } from '../../../src/app';

export const password = 'Synthetic password 42!';

export function authenticationFixture({
  googleSecret = 'synthetic-google-secret',
  appOptions,
}: { googleSecret?: string; appOptions?: Omit<AppOptions, 'auth'> } = {}) {
  let postgres: Awaited<ReturnType<typeof testPostgres>>;
  let resource: ReturnType<typeof createDatabase>;
  let server: Server;
  let runtime: ReturnType<typeof createAuthentication>;
  let origin: string;
  const messages: Parameters<MailTransport['send']>[0][] = [];
  let failMail = false;

  beforeAll(async () => {
    const result1 = await testPostgres();

    postgres = result1;
    resource = createDatabase(postgres.url);
    server = createServer();

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = authConfig({
      origin,
      secret: 'synthetic-session-secret-more-than-32-bytes',
      googleClientId: 'synthetic-client.apps.googleusercontent.com',
      googleClientSecret: googleSecret,
      totpKey: Buffer.alloc(32, 7).toString('base64url'),
    });

    const mail: MailTransport = {
      async send(message) {
        if (failMail) {
          throw new Error('synthetic_delivery_failure');
        }

        messages.push(message);
      },
      close: () => undefined,
    };

    runtime = createAuthentication({ database: resource.db, pool: resource.pool, config, mail });
    server.on('request', createApp({ ...appOptions, auth: runtime }));
  }, 120000);
  beforeEach(async () => {
    await resource.db.delete(authSchema.rateLimits);

    failMail = false;
  });
  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    await resource?.close();

    await postgres?.stop();
  }, 120000);
  const lastCode = (email: string) => {
    const sent = messages.filter((message) => message.to === email).at(-1);
    const code = sent?.text.match(/\b\d{6}\b/)?.[0];

    expect(code, 'a synthetic email must contain the expected code').toBeDefined();

    return code!;
  };
  const client = async () => {
    let cookie = '';
    let csrf = '';
    const call = async (method: string, path: string, input?: unknown, headers?: Record<string, string>) => {
      const response = await fetch(`${origin}${/^\/(?:vault|notifications)\//.test(path) ? '' : '/auth'}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          cookie,
          origin,
          'x-csrf-token': csrf,
          ...(input === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
      });
      const setCookie = response.headers.get('set-cookie');

      if (setCookie) {
        cookie = setCookie.split(';')[0];
      }

      let data;

      if (response.headers.get('content-type')?.includes('application/json')) {
        const received = await response.json();

        data = received;
      }

      if (data?.csrfToken) {
        csrf = data.csrfToken;
      }

      return { status: response.status, data, response };
    };
    const first = await call('GET', '/session');

    expect(first.status).toBe(200);

    return {
      call,
      get cookie() {
        return cookie;
      },
      get csrf() {
        return csrf;
      },
    };
  };
  const signup = async (email = `${randomUUID()}@example.test`) => {
    const browser = await client();
    const created = await browser.call('POST', '/password/sign-up', { email, password });

    expect(created.status).toBe(201);
    expect(created.data.access).toBe('unverified');
    const verified = await browser.call('POST', '/email/verify', {
      flowId: created.data.flowId,
      code: lastCode(email),
    });

    expect(verified.status).toBe(200);
    expect(verified.data.access).toBe('full');

    return { browser, email, userId: verified.data.user.id as string };
  };

  async function prove(
    browser: Awaited<ReturnType<typeof client>>,
    intent: ChangeIntent,
    factor: string | { totp: string; offset?: number } | { device: ReturnType<typeof authenticator>; userId: string },
  ) {
    let method: 'email' | 'totp' | 'passkey' = 'email';

    if (typeof factor !== 'string') {
      method = 'totp' in factor ? 'totp' : 'passkey';
    }

    const verifier = randomBytes(32).toString('base64url');
    const started = await browser.call('POST', '/change-proof/start', { verifier, method, intent });

    expect(started).toMatchObject({ status: 200 });
    const ref = { operationId: started.data.operationId, verifier };

    if (typeof factor === 'string') {
      const proved = await browser.call('POST', '/change-proof/verify', { ...ref, code: lastCode(factor) });

      expect(proved.status).toBe(200);
    } else if ('totp' in factor) {
      const code = await generate({ secret: factor.totp, epoch: Math.floor(Date.now() / 1000) + (factor.offset ?? 0) });
      const proved = await browser.call('POST', '/change-proof/verify', { ...ref, code });

      expect(proved.status).toBe(200);
    } else {
      const options = await browser.call('POST', '/change-proof/vault/options', { launchRef: started.data.launchRef });

      expect(options.status).toBe(200);
      const assertion = factor.device.authenticate(options.data.options.challenge, origin, runtime.config.vaultRpId, {
        userId: factor.userId,
      });
      const proved = await browser.call('POST', '/change-proof/vault/verify', {
        operationId: ref.operationId,
        challengeId: options.data.challengeId,
        response: assertion,
      });

      expect(proved.status).toBe(200);
    }

    return ref;
  }

  async function establishTotp(browser: Awaited<ReturnType<typeof client>>, enrollmentId: string) {
    await resource.db
      .update(authSchema.totpEnrollments)
      .set({ activatedAt: new Date(Date.now() - 25 * 3600_000), lastStep: -1 })
      .where(eq(authSchema.totpEnrollments.id, enrollmentId));

    await resource.pool.query("update auth_sessions set sess = sess - 'totpEnrolled' where sess->>'csrf' = $1", [
      browser.csrf,
    ]);
  }

  async function forceRollback(event: 'insert' | 'update' | 'delete', table: string, call: () => Promise<unknown>) {
    await resource.pool.query(
      "create function synthetic_rollback() returns trigger language plpgsql as $$ begin raise exception 'synthetic rollback'; end $$",
    );

    await resource.pool.query(
      `create trigger synthetic_rollback before ${event} on ${table} for each row execute function synthetic_rollback()`,
    );

    try {
      await expect(call()).resolves.toMatchObject({ status: 503 });
    } finally {
      await resource.pool.query(`drop trigger synthetic_rollback on ${table}`);

      await resource.pool.query('drop function synthetic_rollback()');
    }
  }

  return {
    client,
    signup,
    lastCode,
    prove,
    establishTotp,
    forceRollback,
    messages,
    get runtime() {
      return runtime;
    },
    get compose() {
      return postgres.compose;
    },
    get db() {
      return resource.db;
    },
    get pool() {
      return resource.pool;
    },
    get origin() {
      return origin;
    },
    failDelivery(fail = true) {
      failMail = fail;
    },
  };
}
