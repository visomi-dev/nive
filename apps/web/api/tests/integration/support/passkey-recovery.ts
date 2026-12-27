import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createDatabase } from '@visomi-stack/backend-db';
import type { MailTransport } from '@visomi-stack/backend-shared';
import { authenticator } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { afterAll, beforeAll, expect } from 'vitest';

import { authConfig, createApp, createAuthentication, type AppOptions } from '../../../src/app';
import type { ChangeIntent } from '../../../src/auth/change-proof/contract';
import { replacementContracts } from '../../../src/auth/passkeys/contract';
import { passkeyRecoveryContracts } from '../../../src/auth/passkeys/recovery-contract';

export const origin = 'http://vault.nive.localhost';
export const authOrigin = 'http://auth.nive.localhost';
export const appOrigin = 'http://app.nive.localhost';
export const config = authConfig({
  origin,
  authOrigin,
  appOrigin,
  secret: 'synthetic-session-secret-for-recovery-tests',
  googleClientId: 'synthetic-client',
  totpKey: Buffer.alloc(32, 7).toString('base64url'),
});
export const sent: Parameters<MailTransport['send']>[0][] = [];
export const failed: string[] = [];
export const mailState = { fail: false };
let fixture: Awaited<ReturnType<typeof testPostgres>>;

export let resource: ReturnType<typeof createDatabase>;
let server: Server;

let nextAddress = 2;

export async function serve(surface?: AppOptions['surface'], googleEnabled = true) {
  const auth = createAuthentication({
    database: resource.db,
    pool: resource.pool,
    config: { ...config, googleClientId: googleEnabled ? config.googleClientId : undefined },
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
  const instance = await serve();

  server = instance;
}, 120_000);

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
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

export async function stage(client: Browser, operationId: string, previous: Account, candidate = authenticator()) {
  const creation = await client.post(replacement.options.path, { operationId, pinScopes: [] });

  expect(creation.status).toBe(200);
  expect(creation.body.options.excludeCredentials).toEqual([expect.objectContaining({ id: previous.device.id })]);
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

export async function appPasskeyProof(previous: Account, intent: ChangeIntent) {
  const app = await browser(appOrigin);
  const verifier = randomBytes(32).toString('base64url');
  const issuedHandoff = await previous.owner.post('/handoff/issue', {
    target: appOrigin,
    challenge: createHash('sha256').update(verifier).digest('base64url'),
  });

  await expect(
    app.post('/handoff/exchange', { code: issuedHandoff.body.handoffCode, verifier }),
  ).resolves.toMatchObject({
    status: 200,
  });

  await expect(app.call('GET', '/auth/session')).resolves.toMatchObject({ body: { access: 'full' } });

  const started = await app.post('/change-proof/start', {
    verifier,
    method: 'passkey',
    intent,
  });

  expect(started.status).toBe(200);
  const launchRef = new URL(started.body.launchUrl).hash.slice(1);
  const options = await previous.owner.post('/change-proof/vault/options', { launchRef });
  const verified = await previous.owner.post('/change-proof/vault/verify', {
    operationId: started.body.operationId,
    challengeId: options.body.challengeId,
    response: previous.device.authenticate(options.body.options.challenge, origin, config.vaultRpId, {
      userId: previous.id,
    }),
  });
  const proof = { operationId: started.body.operationId, verifier };

  await expect(
    app.post('/change-proof/verify', {
      ...proof,
      completion: new URL(verified.body.returnTo).hash.slice(1),
    }),
  ).resolves.toMatchObject({ status: 200 });

  return { app, proof };
}
