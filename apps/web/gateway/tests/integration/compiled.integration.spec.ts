import '@visomi-stack/dev-testing/loopback-origins';

import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as nodeRequest } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { join, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { createDatabase } from '@visomi-stack/backend-db';
import { authenticator, startHttpChild } from '@visomi-stack/dev-testing';
import { testPostgres } from '@visomi-stack/dev-testing/postgres';
import { SMTPServer } from 'smtp-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadApi } from '../../src/api-module';
import { loadSite } from '../../src/site-module';

const execute = promisify(execFile);
const root = resolvePath(import.meta.dirname, '../../../../..');
const output = join(root, 'dist/apps/web/gateway');
let directory: string;
let postgres: Awaited<ReturnType<typeof testPostgres>>;
let probe: ReturnType<typeof createDatabase>;
let smtp: SMTPServer;
let smtpPort: number;
const messages: string[] = [];

beforeAll(async () => {
  await mkdir(join(root, 'tmp/api-e2e'), { recursive: true });

  const temporary = await mkdtemp(join(root, 'tmp/api-e2e/gateway-'));
  const cluster = await testPostgres(join(temporary, 'postgres.json'));

  directory = temporary;
  postgres = cluster;
  probe = createDatabase(postgres.url);
  smtp = new SMTPServer({
    disabledCommands: ['AUTH', 'STARTTLS'],
    logger: false,
    onData(stream, _session, callback) {
      let raw = '';

      stream.on('data', (chunk) => {
        raw += String(chunk);
      });
      stream.on('end', () => {
        messages.push(raw);
        callback();
      });
    },
  });

  await new Promise<void>((ready) => smtp.listen(0, '127.0.0.1', ready));

  smtpPort = ((smtp as unknown as { server: Server }).server.address() as AddressInfo).port;
}, 120000);

afterAll(async () => {
  if (smtp) {
    await new Promise<void>((ready) => smtp.close(ready));
  }

  await probe?.close();

  await postgres?.stop();

  if (directory) {
    await rm(directory, { recursive: true, force: true });
  }
}, 120000);

async function launch(databaseUrl?: string, trustProxy?: string, secure = false) {
  const listener = createServer();

  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));

  const { port } = listener.address() as AddressInfo;

  await new Promise<void>((resolve) => listener.close(() => resolve()));

  const protocol = secure ? 'https' : 'http';
  const authOrigin = `${protocol}://auth.nive.localhost:${port}`;
  const vaultOrigin = `${protocol}://vault.nive.localhost:${port}`;
  const mainOrigin = `${protocol}://www.nive.localhost:${port}`;
  const gateway = await startHttpChild([join(output, 'main.js')], {
    cwd: directory,
    env: {
      NODE_ENV: 'test',
      PORT: String(port),
      SITE_ORIGIN: mainOrigin,
      AUTH_ORIGIN: authOrigin,
      APP_ORIGIN: `${protocol}://app.nive.localhost:${port}`,
      VAULT_ORIGIN: vaultOrigin,
      ...(trustProxy ? { AUTH_TRUST_PROXY: trustProxy } : {}),
      ...(databaseUrl
        ? {
            SMTP_HOST: '127.0.0.1',
            SMTP_PORT: String(smtpPort),
            SMTP_FROM: 'auth@example.test',
            SMTP_ALLOW_INSECURE_LOCAL: 'true',
            DATABASE_URL: databaseUrl,
            AUTH_RP_ID: 'nive.localhost',
            SESSION_SECRET: randomBytes(32).toString('base64url'),
          }
        : {}),
    },
  });

  return {
    url: `http://vault.nive.localhost:${port}`,
    authUrl: `http://auth.nive.localhost:${port}`,
    appUrl: `http://app.nive.localhost:${port}`,
    appOrigin: `${protocol}://app.nive.localhost:${port}`,
    siteUrl: `http://www.nive.localhost:${port}`,
    authOrigin,
    vaultOrigin,
    mainOrigin,
    cleanup: gateway.cleanup,
    async stop(signal: NodeJS.Signals) {
      gateway.child.kill(signal);
      const [code] = await gateway.closed;

      return {
        code,
        diagnostics: gateway.stderr,
        events: gateway.stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      };
    },
  };
}

describe('compiled ESM gateway and embedded API', () => {
  it('loads the compiled Astro handler and resolves its public assets without listening', async () => {
    const site = await loadSite(pathToFileURL(join(root, 'dist/apps/web/site/server/entry.mjs')));

    expect(site.handler).toBeTypeOf('function');
    expect(site.clientDirectory).toBe(join(root, 'dist/apps/web/site/client/'));
    const script = `
      import net from 'node:net';
      net.Server.prototype.listen = () => { throw new Error('unexpected listener'); };
      net.Socket.prototype.connect = () => { throw new Error('unexpected connection'); };
      const rejections = process.listenerCount('unhandledRejection');
      const site = await import(${JSON.stringify(pathToFileURL(join(root, 'dist/apps/web/site/server/entry.mjs')).href)});
      console.log(JSON.stringify({ handler: typeof site.handler,
        rejectionListeners: process.listenerCount('unhandledRejection') - rejections }));
    `;
    const result = await execute(process.execPath, ['--input-type=module', '-e', script], {
      cwd: directory,
      timeout: 5000,
    });

    expect(JSON.parse(result.stdout)).toEqual({ handler: 'function', rejectionListeners: 0 });
  });
  it('preserves Node failure behavior for unhandled rejections outside SSR', async () => {
    const script = `
      await import(${JSON.stringify(pathToFileURL(join(root, 'dist/apps/web/site/server/entry.mjs')).href)});
      Promise.reject(new Error('synthetic_unhandled_failure'));
      setTimeout(() => console.log('unexpected_continuation'), 20);
    `;

    await expect(
      execute(process.execPath, ['--input-type=module', '-e', script], {
        cwd: directory,
        timeout: 5000,
      }),
    ).rejects.toMatchObject({ code: 1 });
  });
  it('delegates real Astro conversion errors without recording the query or exception', async () => {
    const gateway = await launch();

    try {
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const request = nodeRequest(
          `${gateway.siteUrl}/en/?reviewMarker=synthetic_private_query`,
          {
            method: 'TRACE',
            headers: { host: new URL(gateway.mainOrigin).host },
          },
          (incoming) => {
            let body = '';

            incoming.on('data', (chunk) => {
              body += String(chunk);
            });
            incoming.on('end', () => resolve({ status: incoming.statusCode!, body }));
          },
        );

        request.on('error', reject);
        request.end();
      });

      expect(response).toEqual({ status: 500, body: JSON.stringify({ error: 'internal_error' }) });
      const result = await gateway.stop('SIGTERM');

      expect(result.code).toBe(0);
      const logs = JSON.stringify(result.events);

      expect(logs).not.toContain('synthetic_private_query');
      expect(logs).not.toContain('TypeError');
      expect(result.diagnostics).not.toContain('synthetic_private_query');
      expect(result.diagnostics).not.toContain('TypeError');
      expect(result.events).toContainEqual(expect.objectContaining({ event: 'http.request', status: 500 }));
    } finally {
      await gateway.cleanup();
    }
  });
  it('limits Angular rendering by client and globally while continuing to serve its static assets', async () => {
    const gateway = await launch(undefined, '127.0.0.1');

    try {
      const headers = { host: new URL(gateway.vaultOrigin).host, 'x-forwarded-for': '192.0.2.1' };
      const document = await fetch(`${gateway.url}/en/missing-page`, { headers });
      const html = await document.text();
      const stylesheet = html.match(/href="([^"]+\.css)"/)?.[1];

      expect(document.status).toBe(404);
      expect(stylesheet).toBeTruthy();

      for (let count = 0; count < 60; count++) {
        const response = await fetch(`${gateway.url}/en/ssr-limit-probe`, { headers, method: 'OPTIONS' });

        await response.arrayBuffer();

        expect(response.status).toBe(405);
        expect(response.headers.get('allow')).toBe('GET, HEAD');
      }

      const unsupported = await fetch(`${gateway.url}/unsupported/ssr-limit-probe`, { headers });

      expect(unsupported.status).toBe(404);
      expect(unsupported.headers.has('ratelimit')).toBe(false);

      await unsupported.arrayBuffer();

      for (let client = 1; client <= 10; client++) {
        for (let count = client === 1 ? 1 : 0; count < 60; count++) {
          const response = await fetch(`${gateway.url}/en/ssr-limit-probe`, {
            headers: { ...headers, 'x-forwarded-for': `192.0.2.${client}` },
            redirect: 'manual',
          });

          await response.arrayBuffer();

          expect(response.status).not.toBe(429);
        }

        if (client === 1) {
          const limited = await fetch(`${gateway.url}/en/missing-page`, {
            headers: { ...headers, accept: 'text/html' },
          });

          expect(limited.status).toBe(429);
          expect(limited.headers.get('retry-after')).toBeTruthy();

          await expect(limited.text()).resolves.toContain('Too many requests');
        }
      }

      const rejected = await fetch(`${gateway.url}/en/missing-page`, {
        headers: { ...headers, 'x-forwarded-for': '192.0.2.11' },
        redirect: 'manual',
      });

      expect(rejected.status).toBe(429);
      expect(rejected.headers.get('retry-after')).toBeTruthy();

      await expect(rejected.json()).resolves.toEqual({ error: 'rate_limited' });

      const asset = await fetch(new URL(stylesheet!, `${gateway.url}/en/`), { headers });

      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toContain('text/css');

      await asset.arrayBuffer();
    } finally {
      await gateway.cleanup();
    }
  }, 30_000);

  it('loads the actual compiled API through the gateway module boundary without starting it', async () => {
    const api = await loadApi(pathToFileURL(join(root, 'dist/apps/web/api/app.js')));

    expect(api.createApp).toBeTypeOf('function');
    expect(api.authConfig).toBeTypeOf('function');
    expect(api.createAuthentication).toBeTypeOf('function');
  });
  it('exports an import-safe ESM app with runtime metadata and no bundled API source', async () => {
    const script = `
      import net from 'node:net';
      let listens = 0, connections = 0, intervals = 0;
      const signals = process.listenerCount('SIGTERM') + process.listenerCount('SIGINT');
      net.Server.prototype.listen = () => { listens++; throw new Error('unexpected listener'); };
      net.Socket.prototype.connect = () => { connections++; throw new Error('unexpected connection'); };
      global.setInterval = () => { intervals++; throw new Error('unexpected interval'); };
      const app = await import(${JSON.stringify(pathToFileURL(join(output, 'app.js')).href)});
      app.createGatewayApp({ api: { createApp: () => (_request, _response, next) => next() } });
      console.log(JSON.stringify({ listens, connections, intervals,
        signals: process.listenerCount('SIGTERM') + process.listenerCount('SIGINT') - signals,
        exports: Object.keys(app).sort() }));
    `;
    const result = await execute(process.execPath, ['--input-type=module', '-e', script], {
      cwd: directory,
      timeout: 5000,
    });

    expect(JSON.parse(result.stdout)).toEqual({
      listens: 0,
      connections: 0,
      intervals: 0,
      signals: 0,
      exports: ['createGatewayApp'],
    });
    const metadataFile = await readFile(join(output, 'package.json'), 'utf8');
    const metadata = JSON.parse(metadataFile);

    expect(metadata.type).toBe('module');
    expect(metadata.exports).toEqual({ '.': './app.js', './app': './app.js' });
    expect(metadata.dependencies.pg).toBe('8.23.1');
    expect(metadata.dependencies['drizzle-orm']).toBe('1.0.0-rc.5');
    expect(metadata.dependencies['injection-js']).toBe('2.6.1');
    expect(metadata.dependencies['express-rate-limit']).toBe('8.5.2');
    expect(metadata.dependencies.zod).toBe('4.6.6');
    expect(metadata.dependencies['zod-openapi']).toBe('6.0.2');
    expect(metadata.dependencies.helmet).toBe('8.3.0');
    const mapFile = await readFile(join(output, 'main.js.map'), 'utf8');
    const map = JSON.parse(mapFile);

    expect(map.sources.some((source: string) => /api\/src\//.test(source))).toBe(false);
    expect(map.sources.some((source: string) => /\.(spec|test)\./.test(source))).toBe(false);
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('mounts /api from its sibling artifact and drains on %s', async (signal) => {
    const gateway = await launch();

    try {
      const specification = await fetch(`${gateway.url}/api/openapi.json`, {
        headers: { host: new URL(gateway.vaultOrigin).host },
      });

      expect(specification.status).toBe(404);
      const paths = ['/api/', '/api/auth/session', '/api/missing', '/missing'];
      const responses = await Promise.all(
        paths.map((path) =>
          fetch(gateway.url + path, { redirect: 'manual', headers: { host: new URL(gateway.vaultOrigin).host } }),
        ),
      );

      expect(responses.map((response) => response.status)).toEqual([404, 503, 404, 404]);
      for (const response of responses) {
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('content-security-policy')).toContain("script-src 'self'");
        expect(response.headers.has('strict-transport-security')).toBe(false);
      }
      const ids = responses.map((response) => response.headers.get('x-request-id'));

      expect(new Set(ids).size).toBe(paths.length);
      const error = await responses[0].json();

      expect(error).toEqual({ error: 'not_found' });
      const result = await gateway.stop(signal);
      const requests = result.events.filter((event) => event.event === 'http.request');

      expect(result.code).toBe(0);
      expect(requests).toHaveLength(paths.length + 1);
      expect(result.events.every((event) => event.service === 'web-gateway')).toBe(true);
      expect(result.events.filter((event) => event.event === 'runtime.started')).toHaveLength(1);
      expect(result.events.filter((event) => event.event === 'runtime.stopped')).toHaveLength(1);
    } finally {
      await gateway.cleanup();
    }
  });

  it('does not persist HTTPS session cookies when the ingress is not trusted', async () => {
    const gateway = await launch(postgres.url, undefined, true);

    try {
      const response = await fetch(`${gateway.url}/api/auth/session`, {
        headers: { host: new URL(gateway.vaultOrigin).host, 'x-forwarded-proto': 'https' },
      });
      const anonymous = await response.json();

      expect(response.status).toBe(200);
      expect(response.headers.getSetCookie()).toEqual([]);
      const mutation = await fetch(`${gateway.url}/api/auth/handoff/exchange`, {
        method: 'POST',
        headers: {
          host: new URL(gateway.vaultOrigin).host,
          origin: gateway.vaultOrigin,
          'x-forwarded-proto': 'https',
          'x-csrf-token': anonymous.csrfToken,
          'content-type': 'application/json',
        },
        body: '{}',
      });

      expect(mutation.status).toBe(403);

      await expect(mutation.json()).resolves.toEqual({ error: 'csrf_invalid' });
    } finally {
      await gateway.cleanup();
    }
  });

  it.each([
    { trustProxy: undefined, secure: false },
    { trustProxy: '127.0.0.1', secure: true },
    { trustProxy: '1-hop', secure: true },
  ])(
    'uses one inherited auth chain with real PostgreSQL, valid WebAuthn and pool cleanup ($trustProxy)',
    async ({ trustProxy, secure }) => {
      const name = `gateway_${randomUUID()}`;
      const connection = new URL(postgres.url);

      connection.searchParams.set('application_name', name);
      const gateway = await launch(connection.toString(), trustProxy, secure);
      const { authOrigin, vaultOrigin } = gateway;
      const device = authenticator();
      const clients = {
        auth: { cookie: '', token: '' },
        app: { cookie: '', token: '' },
        vault: { cookie: '', token: '' },
      };
      let requests = 0;
      const request = async (
        method: string,
        path: string,
        body?: unknown,
        surface: 'auth' | 'app' | 'vault' = 'vault',
      ) => {
        const origin = { auth: authOrigin, app: gateway.appOrigin, vault: gateway.vaultOrigin }[surface];
        const client = clients[surface];
        const base = {
          auth: `${gateway.authUrl}/auth`,
          app: `${gateway.appUrl}/api/auth`,
          vault: `${gateway.url}/api/auth`,
        }[surface];
        const response = await fetch(base + path, {
          method,
          headers: {
            host: new URL(origin).host,
            origin,
            ...(secure ? { 'x-forwarded-proto': 'https' } : {}),
            cookie: client.cookie,
            'x-csrf-token': client.token,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        const updated = response.headers.getSetCookie()[0];

        if (updated) {
          if (secure) {
            const cookie = { auth: 'auth', app: 'app', vault: 'sid' }[surface];

            expect(updated.startsWith(`__Host-visomi.${cookie}=`)).toBe(true);
            expect(updated).toContain('Secure');
            expect(updated).toContain('HttpOnly');
            expect(updated).toContain('SameSite=Lax');
            expect(updated).not.toMatch(/;\s*Domain=/i);
          }

          client.cookie = updated.split(';')[0];
        }

        requests++;
        const responseBody = await (response.status === 204 ? undefined : response.json());

        return { status: response.status, body: responseBody };
      };

      try {
        const anonymous = await request('GET', '/session');

        clients.vault.token = anonymous.body.csrfToken;
        expect(anonymous.status).toBe(200);
        expect(anonymous.body.authenticated).toBe(false);
        const denied = await request('GET', '/passkeys');

        expect(denied.status).toBe(404);
        expect(denied.body).toEqual({ error: 'not_found' });
        const csrfToken = clients.vault.token;

        clients.vault.token = 'synthetic_invalid_csrf';
        const forbidden = await request('POST', '/passkeys/combined/registration/options', {});

        clients.vault.token = csrfToken;
        expect(forbidden.status).toBe(403);
        expect(forbidden.body).toEqual({ error: 'csrf_invalid' });
        const signup = await request('POST', '/passkeys/combined/registration/options', {
          email: `${randomUUID()}@example.test`,
        });
        const originalCookie = clients.vault.cookie;
        const registered = await request('POST', '/passkeys/combined/registration/verify', {
          challengeId: signup.body.challengeId,
          response: device.register(signup.body.options.challenge, vaultOrigin, 'vault.nive.localhost'),
        });

        expect(registered.status).toBe(201);
        expect(clients.vault.cookie).not.toBe(originalCookie);
        clients.vault.token = registered.body.csrfToken;
        const sent = messages.at(-1);
        const code = sent?.match(/\b\d{6}\b/)?.[0];

        if (!sent || !code) {
          throw new Error('Expected a registration email with a verification code');
        }

        const mail = sent.replaceAll(/=\r?\n/g, '').replaceAll('=3D', '=');

        expect(mail).toContain(`${gateway.mainOrigin}/static/brand/email/v3/nive.png`);
        const verified = await request('POST', '/email/verify', { flowId: registered.body.flowId, code });

        expect(verified.status).toBe(200);
        clients.vault.token = verified.body.csrfToken;
        for (const surface of ['app', 'auth'] as const) {
          const verifier = randomBytes(32).toString('base64url');
          const initial = await request('GET', '/session', undefined, surface);

          clients[surface].token = initial.body.csrfToken;
          const issued = await request('POST', '/handoff/issue', {
            target: surface === 'app' ? gateway.appOrigin : authOrigin,
            challenge: createHash('sha256').update(verifier).digest('base64url'),
          });

          expect(issued.status).toBe(200);
          const exchange = { code: issued.body.handoffCode, verifier };
          const exchanged = await request('POST', '/handoff/exchange', exchange, surface);

          expect(exchanged.status).toBe(200);
          const established = await request('GET', '/session', undefined, surface);

          expect(established.body.user.id).toBe(registered.body.user.id);
          clients[surface].token = established.body.csrfToken;
          const replay = await request('POST', '/handoff/exchange', exchange, surface);

          expect(replay.status).toBe(401);
        }

        const listed = await request('GET', '/passkeys/vault-credentials');
        const vaultCookie = clients.vault.cookie;

        expect(listed.status).toBe(200);
        expect(listed.body.credentialIds).toHaveLength(1);
        clients.vault.cookie = clients.app.cookie;
        const rejected = await request('GET', '/session');

        expect(rejected.body.authenticated).toBe(false);
        clients.vault.cookie = clients.app.cookie.replace(/visomi\.app=/, 'visomi.sid=');
        const wrongSignature = await request('GET', '/session');

        expect(wrongSignature.body.authenticated).toBe(false);
        clients.vault.cookie = vaultCookie;
        const logout = await request('POST', '/logout', {});

        expect(logout.status).toBe(204);
        const account = await request('GET', '/session', undefined, 'app');

        expect(account.body.authenticated).toBe(false);
        const session = await request('GET', '/session');

        clients.vault.token = session.body.csrfToken;
        expect(session.body.authenticated).toBe(false);
        const pending = await request('POST', '/passkeys/combined/authentication/options', {});
        const login = await request('POST', '/passkeys/combined/authentication/verify', {
          challengeId: pending.body.challengeId,
          response: device.authenticate(pending.body.options.challenge, vaultOrigin, 'vault.nive.localhost', {
            userId: registered.body.user.id,
          }),
        });

        expect(login.status).toBe(200);
        expect(login.body.user.id).toBe(registered.body.user.id);
        const active = await probe.pool.query('SELECT count(*) FROM pg_stat_activity WHERE application_name = $1', [
          name,
        ]);

        expect(Number(active.rows[0].count)).toBeGreaterThan(0);
        const result = await gateway.stop('SIGTERM');
        const closed = await probe.pool.query('SELECT count(*) FROM pg_stat_activity WHERE application_name = $1', [
          name,
        ]);

        expect(result.code).toBe(0);
        expect(Number(closed.rows[0].count)).toBe(0);
        expect(result.events.filter((event) => event.event === 'http.request')).toHaveLength(requests);
        expect(result.events.every((event) => event.service === 'web-gateway')).toBe(true);
      } finally {
        await gateway.cleanup();
      }
    },
  );
});
