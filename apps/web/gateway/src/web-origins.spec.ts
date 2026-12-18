import { once } from 'node:events';
import { IncomingMessage, ServerResponse, request as httpRequest } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { Router, type Request, type RequestHandler, type Response } from 'express';
import { expect, it, vi } from 'vitest';

import { createGatewayApp } from './app';
import { webOrigins } from './web-origins';

const apiResponse: RequestHandler = (_request, response) => {
  response.json({});
};

const origins = {
  site: 'https://www.nive.example.test',
  auth: 'https://auth.nive.example.test',
  app: 'https://app.nive.example.test',
  vault: 'https://vault.nive.example.test',
  legacy: 'https://legacy.example.test',
  apex: 'https://nive.example.test',
};
const api = { createApp: () => apiResponse, authConfig: vi.fn(), createAuthentication: vi.fn() };

it('keeps the vault CSP limited to local sources and disables framing', async () => {
  const app = createGatewayApp({ api, auth: { middleware: [], googleEnabled: true }, origins });
  const request = new IncomingMessage(new Socket()) as Request;

  request.method = 'GET';
  request.url = '/api/';
  request.headers.host = 'vault.nive.example.test';
  request.rawHeaders = ['Host', request.headers.host];
  const response = new ServerResponse(request);

  await new Promise<void>((resolve, reject) => {
    vi.spyOn(response, 'end').mockImplementation(() => {
      resolve();

      return response;
    });
    app(request, response as Response, reject);
  });

  const policy = String(response.getHeader('content-security-policy'));
  const directives = Object.fromEntries(
    policy.split(';').map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);

      return [name, sources];
    }),
  );
  const nonce = directives['script-src'][1];

  expect(nonce).toMatch(/^'nonce-[A-Za-z0-9+/]{43}='$/);
  expect(directives).toEqual({
    'default-src': ["'none'"],
    'script-src': ["'self'", nonce, "'wasm-unsafe-eval'"],
    'style-src': ["'self'", nonce],
    'connect-src': ["'self'"],
    'font-src': ["'self'"],
    'frame-src': ["'none'"],
    'frame-ancestors': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'img-src': ["'self'", 'data:', 'blob:'],
    'worker-src': ["'self'"],
    ...(directives['upgrade-insecure-requests'] && { 'upgrade-insecure-requests': [] }),
  });
});

it('validates origins before startup', () => {
  expect(webOrigins({}, 3000)).toEqual({
    site: 'http://www.nive.localhost:3000',
    auth: 'http://auth.nive.localhost:3000',
    app: 'http://app.nive.localhost:3000',
    vault: 'http://vault.nive.localhost:3000',
    apex: undefined,
    legacy: undefined,
  });
  expect(
    webOrigins(
      {
        SITE_ORIGIN: origins.site,
        AUTH_ORIGIN: origins.auth,
        APP_ORIGIN: origins.app,
        VAULT_ORIGIN: origins.vault,
        LEGACY_ORIGIN: origins.legacy,
        APEX_ORIGIN: origins.apex,
      },
      3000,
    ),
  ).toEqual(origins);
  expect(() => webOrigins({ NODE_ENV: 'production' }, 3000)).toThrow();
  expect(() => webOrigins({ AUTH_ORIGIN: origins.vault, VAULT_ORIGIN: origins.vault }, 3000)).toThrow();
  expect(() => webOrigins({ LEGACY_ORIGIN: `${origins.legacy}/migrate` }, 3000)).toThrow();
});

const authHost = 'auth.nive.example.test';
const appHost = 'app.nive.example.test';
const siteHost = 'www.nive.example.test';
const legacyHost = 'legacy.example.test';
const vaultHost = 'vault.nive.example.test';
const entryDirectory = fileURLToPath(new URL('../../../../dist/apps/web/gateway/entries/', import.meta.url));

it.each([true, false])('routes hosted paths with Google enabled %s', async (googleEnabled) => {
  const server = createGatewayApp({
    api,
    origins,
    auth: { middleware: [], googleEnabled, snapshot: vi.fn() },
    trustProxy: 1,
    browserTelemetry: { context: (_request, _response, next) => next(), router: Router() },
    entryDirectory,
    application: {
      createApp: () => apiResponse,
      clientDirectory: fileURLToPath(new URL('../../../../dist/apps/web/app/browser/', import.meta.url)),
    },
    vaultApplication: {
      createApp: () => apiResponse,
      clientDirectory: fileURLToPath(new URL('../../../../dist/apps/web/vault/browser/', import.meta.url)),
    },
  }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;
  const status = (host: string, path: string, method = 'GET', forwarded?: string, origin?: string) =>
    new Promise<number>((resolve, reject) => {
      const headers = { host, ...(forwarded && { 'x-forwarded-host': forwarded }), ...(origin && { origin }) };

      httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      })
        .on('error', reject)
        .end();
    });

  try {
    const calls: [number, string, string, string?, string?, string?][] = [
      [200, 'healthcheck.railway.app', '/healthz'],
      [200, siteHost, '/healthz'],
      [200, authHost, '/healthz'],
      [200, appHost, '/healthz'],
      [200, vaultHost, '/healthz'],
      [421, 'unknown.example.test', '/healthz'],
      [421, siteHost, '/', 'GET', vaultHost],
      [301, 'nive.example.test', '/en/'],
      [301, legacyHost, '/app/en/?synthetic=1'],
      [301, legacyHost, '/app/es/auth/sign-in', 'HEAD'],
      [200, legacyHost, '/app/en/app-shell-worker.js'],
      [301, legacyHost, '/'],
      [301, legacyHost, '/app'],
      [301, legacyHost, '/api/vault'],
      [301, legacyHost, '/auth/google?lang=es'],
      [301, legacyHost, '/auth/google/start'],
      [301, legacyHost, '/app/en/security?sample=vault-backup'],
      [301, legacyHost, '/app/es/account'],
      [200, legacyHost, '/vault-migration?lang=es'],
      [200, legacyHost, '/vault-migration'],
      [200, legacyHost, '/vault-migration/migration.js'],
      [404, authHost, '/socket.io/'],
      [404, vaultHost, '/socket.io/'],
      [200, vaultHost, '/en/'],
      [302, vaultHost, '/en/auth/sign-in'],
      [302, vaultHost, '/en/security/devices/review'],
      [404, vaultHost, '/en/account'],
      [404, vaultHost, '/telemetry/errors', 'POST'],
      [302, authHost, '/'],
      [302, authHost, '/es/'],
      [302, vaultHost, '/en/auth/reauthenticate'],
      [200, authHost, '/handoff/send?lang=es'],
      [200, authHost, '/handoff/entry.js'],
      [403, authHost, '/auth/password/sign-in', 'POST', undefined, origins.vault],
      [200, authHost, '/auth/password/sign-in', 'POST', undefined, origins.auth],
      [200, authHost, '/auth/recovery/password', 'POST', undefined, origins.auth],
      [200, authHost, '/auth/recovery/password/complete', 'POST', undefined, origins.auth],
      [404, authHost, '/auth/unknown', 'POST'],
      [200, authHost, '/en/auth/sign-in'],
      [404, authHost, '/en/personal'],
      [404, authHost, '/en/ngsw-worker.js'],
      [200, authHost, '/handoff/send'],
      [200, vaultHost, '/handoff/return'],
      [200, authHost, '/auth/session'],
      [404, authHost, '/api/auth/session'],
      [404, authHost, '/auth/passkeys'],
      [200, appHost, '/en/account'],
      [200, appHost, '/en/admin/observability'],
      [404, appHost, '/en/home'],
      [404, appHost, '/en/auth/sign-in'],
      [404, appHost, '/en/ngsw-worker.js'],
      [404, appHost, '/api/auth/recovery/password', 'POST'],
      [200, appHost, '/handoff/start?lang=es&returnTo=/es/account'],
      [200, appHost, '/handoff/return'],
      [200, appHost, '/api/auth/sessions'],
      [200, appHost, '/api/auth/handoff/exchange', 'POST', undefined, origins.app],
      [403, appHost, '/api/auth/handoff/exchange', 'POST', undefined, origins.vault],
      [200, appHost, '/api/auth/passkeys/11111111-1111-4111-8111-111111111111', 'PATCH'],
      [404, appHost, '/api/auth/passkeys/invalid', 'PATCH'],
      [200, appHost, '/api/auth/google/11111111-1111-4111-8111-111111111111', 'DELETE'],
      [200, appHost, '/api/auth/totp', 'DELETE'],
      [200, appHost, '/api/auth/sessions/synthetic-session', 'DELETE'],
      [404, appHost, '/api/auth/sessions/synthetic-session', 'PUT'],
      [404, vaultHost, '/api/auth/device-approval/approve', 'POST'],
      [404, vaultHost, '/api/auth/recovery/password/complete', 'POST'],
      [404, siteHost, '/api/vault'],
    ];
    const actual = await Promise.all(
      calls.map(([, host, path, method, forwarded, origin]) => status(host, path, method, forwarded, origin)),
    );

    expect(actual).toEqual(calls.map(([code]) => code));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('allows each API only on its configured host and keeps Google on auth', async () => {
  const gateway = createGatewayApp({ api, origins, auth: { middleware: [], googleEnabled: true } });
  const server = gateway.listen(0, '127.0.0.1');

  await once(server, 'listening');

  try {
    const port = (server.address() as AddressInfo).port;

    for (const [path, allowed] of [
      ['/auth/providers', 'auth'],
      ['/api/auth/passkeys', 'app'],
      ['/api/vault/policy', 'vault'],
      ['/api/admin/observability', 'app'],
    ] as const) {
      for (const surface of ['site', 'auth', 'app', 'vault'] as const) {
        const response = await new Promise<{ status?: number; policy?: string }>((resolve, reject) => {
          const request = httpRequest(
            { host: '127.0.0.1', port, path, headers: { host: new URL(origins[surface]).host } },
            (incoming) => {
              incoming.resume();
              incoming.once('end', () =>
                resolve({
                  status: incoming.statusCode,
                  policy: incoming.headers['content-security-policy'],
                }),
              );
            },
          );

          request.on('error', reject);
          request.end();
        });

        expect(response.status).toBe(surface === allowed ? 200 : 404);
        expect(response.policy?.includes('accounts.google.com')).toBe(surface === 'auth');
        expect(response.policy?.includes('wasm-unsafe-eval')).toBe(surface === 'vault');
      }
    }
  } finally {
    server.close();
  }
});
