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

const origins = { main: 'https://nive.example.test', vault: 'https://vault.nive.example.test' };
const api = { createApp: () => apiResponse, authConfig: vi.fn(), createAuthentication: vi.fn() };

it('keeps the vault CSP limited to local sources and the exact migration frame', async () => {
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
    'frame-src': ['https://nive.example.test'],
    'frame-ancestors': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'img-src': ["'self'", 'data:', 'blob:'],
    'worker-src': ["'self'"],
    ...(directives['upgrade-insecure-requests'] && { 'upgrade-insecure-requests': [] }),
  });
});

it('validates both origins and the Angular host allowlist before startup', () => {
  expect(webOrigins({ AUTH_ORIGIN: '', VAULT_ORIGIN: '' }, 3000)).toEqual({
    main: 'http://localhost:3000',
    vault: 'http://vault.localhost:3000',
  });
  expect(webOrigins({ AUTH_ORIGIN: 'http://127.0.0.1' }, 3000).vault).toBe('http://vault.localhost');
  expect(
    webOrigins(
      {
        AUTH_ORIGIN: origins.main,
        VAULT_ORIGIN: origins.vault,
        NG_ALLOWED_HOSTS: 'nive.example.test, vault.nive.example.test',
      },
      3000,
    ),
  ).toEqual(origins);
  expect(() => webOrigins({ AUTH_ORIGIN: origins.vault }, 3000)).not.toThrow();
  expect(() => webOrigins({ AUTH_ORIGIN: origins.main, VAULT_ORIGIN: origins.main }, 3000)).toThrow();
  expect(() => webOrigins({ VAULT_ORIGIN: origins.vault }, 3000)).toThrow();
  expect(() => webOrigins({ NG_ALLOWED_HOSTS: 'localhost' }, 3000)).toThrow();
});

const mainHost = 'nive.example.test';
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
  }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;
  const status = (host: string, path: string, method = 'GET', forwarded?: string) =>
    new Promise<number>((resolve, reject) => {
      const headers = { host, ...(forwarded && { 'x-forwarded-host': forwarded }) };

      httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      })
        .on('error', reject)
        .end();
    });

  try {
    const calls: [number, string, string, string?, string?][] = [
      [200, 'healthcheck.railway.app', '/healthz'],
      [200, mainHost, '/healthz'],
      [200, vaultHost, '/healthz'],
      [421, 'unknown.example.test', '/healthz'],
      [421, mainHost, '/', 'GET', vaultHost],
      [302, mainHost, '/app/en/?synthetic=1'],
      [302, mainHost, '/app/en/', 'HEAD'],
      [404, mainHost, '/app/en/', 'POST'],
      [200, mainHost, '/app/en/app-shell-worker.js'],
      [404, mainHost, '/socket.io/'],
      [404, vaultHost, '/socket.io/'],
      [200, vaultHost, '/app/en/'],
      [200, vaultHost, '/static/brand/isotype.svg'],
      [404, vaultHost, '/telemetry/errors', 'POST'],
      [200, mainHost, '/vault-migration'],
      [200, mainHost, '/vault-migration/migration.js'],
      [404, mainHost, '/auth/google/start'],
      [googleEnabled ? 200 : 404, mainHost, '/auth/google?lang=es'],
      [googleEnabled ? 200 : 404, vaultHost, '/auth/google/start'],
      [googleEnabled ? 200 : 404, vaultHost, '/auth/google/return'],
      [googleEnabled ? 200 : 404, vaultHost, '/auth/google/entry.js'],
      [googleEnabled ? 200 : 404, mainHost, '/api/auth/session'],
      [404, mainHost, '/api/auth/passkeys'],
      [404, mainHost, '/missing'],
    ];
    const actual = await Promise.all(
      calls.map(([, host, path, method, forwarded]) => status(host, path, method, forwarded)),
    );

    expect(actual).toEqual(calls.map(([code]) => code));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
