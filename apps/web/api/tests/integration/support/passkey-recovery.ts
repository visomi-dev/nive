import { randomUUID } from 'node:crypto';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createDatabase } from '@visomi-stack/backend-db';
import type { MailTransport } from '@visomi-stack/backend-shared';
import { authenticator } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { afterAll, beforeAll, expect } from 'vitest';

import { authConfig, createApp, createAuthentication, type AppOptions } from '../../../src/app';
import { replacementContracts } from '../../../src/auth/passkeys/contract';
import { passkeyRecoveryContracts } from '../../../src/auth/passkeys/recovery-contract';

export const origin = 'http://vault.nive.localhost';
export const authOrigin = 'http://auth.nive.localhost';
export const appOrigin = 'http://app.nive.localhost';
export const config = authConfig({
  origin,
  authOrigin,
  appOrigin,
  rpId: 'nive.localhost',
  secret: 'synthetic-session-secret-for-recovery-tests',
  singlePasskeySignup: 'on',
  googleClientId: 'synthetic-client',
  totpKey: Buffer.alloc(32, 7).toString('base64url'),
});
export const sent: Parameters<MailTransport['send']>[0][] = [];
export const failed: string[] = [];
export const mailState = { fail: false };
let fixture: Awaited<ReturnType<typeof testPostgres>>;

export let resource: ReturnType<typeof createDatabase>;
let server: Server;

export let offServer: Server;
let nextAddress = 2;

export async function serve(mode: 'on' | 'off', surface?: AppOptions['surface'], googleEnabled = true) {
  const auth = createAuthentication({
    database: resource.db,
    pool: resource.pool,
    config: { ...config, singlePasskeySignup: mode, googleClientId: googleEnabled ? config.googleClientId : undefined },
    mail: {
      async send(message) {
        if (mailState.fail) {
          failed.push(message.subject);

          throw new Error('synthetic_mail_failure');
        }

        sent.push(message);
      },
      close: () => undefined,
    },
  });
  const instance = createServer(createApp({ auth, surface }));

  await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve));

  return instance;
}

beforeAll(async () => {
  const postgres = await testPostgres();

  fixture = postgres;
  resource = createDatabase(postgres.url);
  const enabled = await serve('on');
  const disabled = await serve('off');

  server = enabled;
  offServer = disabled;
}, 120_000);

afterAll(async () => {
  for (const host of [server, offServer]) {
    if (host) {
      await new Promise<void>((resolve) => host.close(() => resolve()));
    }
  }

  await resource?.close();

  await fixture?.stop();
}, 120_000);

export async function browser(surface = origin, instance = server) {
  let cookie = '';
  let csrf = '';
  const localAddress = `127.0.0.${nextAddress++}`;
  const call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) =>
    new Promise<{ status: number; body: ReturnType<typeof JSON.parse> }>((resolve, reject) => {
      const wire = body === undefined ? undefined : JSON.stringify(body);
      const pending = request(
        {
          hostname: '127.0.0.1',
          localAddress,
          port: (instance.address() as AddressInfo).port,
          path,
          method,
          headers: {
            host: new URL(surface).host,
            origin: surface,
            cookie,
            'x-csrf-token': csrf,
            'x-auth-locale': 'en',
            ...(wire === undefined
              ? {}
              : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(wire)) }),
            ...headers,
          },
        },
        (result) => {
          result.setEncoding('utf8');
          let raw = '';

          result.on('data', (chunk: string) => {
            raw += chunk;
          });
          result.on('end', () => {
            cookie = result.headers['set-cookie']?.[0].split(';')[0] ?? cookie;
            const parsed = raw ? JSON.parse(raw) : undefined;

            csrf = parsed?.csrfToken ?? csrf;
            resolve({ status: result.statusCode!, body: parsed });
          });
        },
      );

      pending.on('error', reject);
      pending.end(wire);
    });
  const post = (path: string, body: unknown) => call('POST', `/auth${path}`, body);

  await expect(call('GET', '/auth/session')).resolves.toMatchObject({ status: 200 });

  return {
    call,
    post,
    get cookie() {
      return cookie;
    },
    get csrf() {
      return csrf;
    },
  };
}

export type Browser = Awaited<ReturnType<typeof browser>>;
export const recovery = passkeyRecoveryContracts;
export const replacement = replacementContracts;
export const invalid = { status: 400, body: { error: 'verification_failed' } };

export async function account() {
  const owner = await browser();
  const device = authenticator();
  const email = `${randomUUID()}@example.test`;
  const options = await owner.post('/passkeys/combined/registration/options', { email });
  const created = await owner.post('/passkeys/combined/registration/verify', {
    challengeId: options.body.challengeId,
    response: device.register(options.body.options.challenge, origin, config.vaultRpId),
  });

  expect(created.status).toBe(201);
  const id = created.body.user.id as string;
  const code = await codeFor(email);
  const verified = await owner.post('/email/verify', { flowId: created.body.flowId, code });

  expect(verified.status).toBe(200);

  return { owner, device, email, id };
}

export type Account = Awaited<ReturnType<typeof account>>;

export async function codeFor(email: string) {
  const latest = () =>
    sent
      .filter((mail) => mail.to === email)
      .at(-1)
      ?.text.match(/\b\d{6}\b/)?.[0];

  await expect.poll(() => Boolean(latest())).toBe(true);

  return latest()!;
}

export async function start(client: Browser, email: string) {
  const result = await client.post(recovery.request.path, { email });

  expect(result.status).toBe(202);
  expect(Object.keys(result.body).sort()).toEqual(['expiresAt', 'flowId']);
  expect(Date.parse(result.body.expiresAt)).toBeGreaterThan(Date.now());
  expect(Date.parse(result.body.expiresAt)).toBeLessThanOrEqual(Date.now() + 600_000);

  return result.body.flowId as string;
}

export async function requestCode(client: Browser, { email }: Account) {
  const count = sent.length;
  const flowId = await start(client, email);

  await expect.poll(() => sent.length).toBe(count + 1);

  const code = await codeFor(email);

  return { flowId, code };
}

export async function prove(client: Browser, previous: Account) {
  const proof = await requestCode(client, previous);
  const verified = await client.post(recovery.verify.path, proof);

  expect(verified.status).toBe(200);
  expect(Object.keys(verified.body).sort()).toEqual(['csrfToken', 'expiresAt', 'operationId']);

  return { proof, operationId: verified.body.operationId as string };
}

export async function stage(client: Browser, operationId: string, previous: Account) {
  const creation = await client.post(replacement.options.path, { operationId, pinScopes: [] });

  expect(creation.status).toBe(200);
  expect(creation.body.options.excludeCredentials).toEqual([expect.objectContaining({ id: previous.device.id })]);
  const candidate = authenticator();
  const assertion = await client.post(replacement.verify.path, {
    operationId,
    challengeId: creation.body.challengeId,
    response: candidate.register(creation.body.options.challenge, origin, config.vaultRpId),
  });

  expect(assertion.status).toBe(200);

  return {
    operationId,
    challengeId: assertion.body.challengeId as string,
    response: candidate.authenticate(assertion.body.options.challenge, origin, config.vaultRpId, {
      userId: previous.id,
    }),
  };
}
