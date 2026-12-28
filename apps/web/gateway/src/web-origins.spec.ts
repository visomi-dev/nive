import { once } from 'node:events';
import { IncomingMessage, ServerResponse, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';

import { type Request, type RequestHandler, type Response } from 'express';
import { expect, it, vi } from 'vitest';

import { createGatewayApp } from './app';
import type { ApplicationModule } from './application-module';
import { webOrigins } from './web-origins';

const apiResponse: RequestHandler = (_request, response) => {
  response.json({});
};

const initializeDocument: RequestHandler = (_request, response, next) => {
  response.set('x-fixture-initialized', 'yes');
  next();
};

const origins = {
  site: 'https://www.nive.example.test',
  auth: 'https://auth.nive.example.test',
  app: 'https://app.nive.example.test',
  vault: 'https://vault.nive.example.test',
  apex: 'https://nive.example.test',
};
const api = { createApp: () => apiResponse, authConfig: vi.fn(), createAuthentication: vi.fn() };

it('keeps the vault CSP limited to local sources and disables framing', async () => {
  const app = createGatewayApp({
    api,
    origins,
    application: { createApp: () => apiResponse, clientDirectory: '/synthetic' },
  });
  const request = new IncomingMessage(new Socket()) as Request;

  request.method = 'GET';
  request.url = '/app/en/';
  request.headers.host = siteHost;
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
    'manifest-src': ["'self'"],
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
  });
  expect(
    webOrigins(
      {
        SITE_ORIGIN: origins.site,
        AUTH_ORIGIN: origins.auth,
        APP_ORIGIN: origins.app,
        VAULT_ORIGIN: origins.vault,
        APEX_ORIGIN: origins.apex,
      },
      3000,
    ),
  ).toEqual(origins);
  expect(() => webOrigins({ NODE_ENV: 'production' }, 3000)).toThrow();
  expect(() => webOrigins({ AUTH_ORIGIN: origins.vault, VAULT_ORIGIN: origins.vault }, 3000)).toThrow();
});

const authHost = 'auth.nive.example.test';
const appHost = 'app.nive.example.test';
const siteHost = 'www.nive.example.test';
const vaultHost = 'vault.nive.example.test';

function hostRequest(port: number, host: string, path: string, method = 'GET') {
  return new Promise<{ status?: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    httpRequest({ hostname: '127.0.0.1', port, method, path, headers: { host } }, (response) => {
      let body = '';

      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body }));
    })
      .on('error', reject)
      .end();
  });
}

it('redirects Claude Desktop bundle downloads on the site host', async () => {
  const server = createGatewayApp({ api, origins }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;
  const path = '/download/nive.mcpb';

  try {
    const download = await hostRequest(port, siteHost, path);
    const head = await hostRequest(port, siteHost, path, 'HEAD');
    const redirect = {
      status: 302,
      headers: {
        location: 'https://github.com/visomi-dev/nive/releases/latest/download/nive.mcpb',
        'cache-control': 'no-store',
      },
    };

    expect(download).toMatchObject(redirect);
    expect(head).toMatchObject({ ...redirect, body: '' });

    await expect(hostRequest(port, new URL(origins.apex).host, path)).resolves.toMatchObject({
      status: 301,
      headers: { location: origins.site + path },
    });

    await expect(hostRequest(port, siteHost, path, 'POST')).resolves.toMatchObject({ status: 404 });

    for (const host of [authHost, appHost, vaultHost]) {
      await expect(hostRequest(port, host, path)).resolves.toMatchObject({ status: 404 });
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('applies the appropriate session policy to documents and keeps assets outside that policy', async () => {
  const application = {
    createApp:
      ({ requiresSession }: Parameters<ApplicationModule['createApp']>[0]): RequestHandler =>
      (request, response) =>
        response.json({ requiresSession: requiresSession?.(request.path) }),
    clientDirectory: '/synthetic/browser',
  };
  const gateway = createGatewayApp({
    api,
    origins,
    application,
    auth: { middleware: [initializeDocument] },
  });
  const server = gateway.listen(0, '127.0.0.1');

  await once(server, 'listening');

  try {
    const port = (server.address() as AddressInfo).port;

    for (const [path, requiresSession] of [
      ['/en/auth/sign-in', false],
      ['/es', false],
      ['/en/security/password', true],
      ['/en/unknown', false],
      ['/es/vault/unlock', true],
      ['/en/household/invite', false],
      ['/es/household/expenses/detail', true],
      ['/en/household/settings/backup', true],
      ['/es/household/expenses/detail/private-id', false],
      ['/en/unknown', false],
      ['/en/main.js', false],
    ] as const) {
      const result = await hostRequest(port, siteHost, `/app${path}`);

      expect(result.status).toBe(200);
      expect(result.headers['x-fixture-initialized']).toBe(path.endsWith('.js') ? undefined : 'yes');
      expect(JSON.parse(result.body)).toEqual({ requiresSession });
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
