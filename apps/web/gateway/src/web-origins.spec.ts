import { once } from 'node:events';
import { IncomingMessage, ServerResponse, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { Socket, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { Router, type Request, type RequestHandler, type Response } from 'express';
import { expect, it, vi } from 'vitest';

import { createGatewayApp } from './app';
import type { ApplicationModule, AuthSnapshot } from './application-module';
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
const entryDirectory = fileURLToPath(new URL('../../../../dist/apps/web/gateway/entries/', import.meta.url));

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

it.each([true, false])('routes hosted paths with Google enabled %s', async (googleEnabled) => {
  const server = createGatewayApp({
    api,
    origins,
    auth: { middleware: [], googleEnabled, snapshot: vi.fn() },
    trustProxy: 1,
    browserTelemetry: { context: (_request, _response, next) => next(), router: Router() },
    entryDirectory,
    authApplication: {
      createApp: () => apiResponse,
      clientDirectory: fileURLToPath(new URL('../../../../dist/apps/web/auth/browser/', import.meta.url)),
    },
    accountApplication: {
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
      [404, authHost, '/socket.io/'],
      [404, vaultHost, '/socket.io/'],
      [200, vaultHost, '/en/'],
      [302, vaultHost, '/en/auth/sign-in'],
      [200, vaultHost, '/en/auth/unknown'],
      [302, vaultHost, '/en/security/devices/review'],
      [404, vaultHost, '/en/account'],
      [404, vaultHost, '/telemetry/errors', 'POST'],
      [302, authHost, '/'],
      [302, authHost, '/es/'],
      [302, vaultHost, '/en/auth/reauthenticate'],
      [303, authHost, '/handoff/send?lang=es'],
      [200, authHost, '/handoff/entry.js'],
      [403, authHost, '/auth/password/sign-in', 'POST', undefined, origins.vault],
      [200, authHost, '/auth/password/sign-in', 'POST', undefined, origins.auth],
      [200, authHost, '/auth/recovery/password', 'POST', undefined, origins.auth],
      [200, authHost, '/auth/recovery/password/complete', 'POST', undefined, origins.auth],
      [404, authHost, '/auth/unknown', 'POST'],
      [200, authHost, '/en/auth/sign-in'],
      [404, authHost, '/en/personal'],
      [404, authHost, '/en/ngsw-worker.js'],
      [303, authHost, '/handoff/send'],
      [200, vaultHost, '/handoff/return'],
      [200, authHost, '/auth/session'],
      [404, authHost, '/api/auth/session'],
      [404, authHost, '/auth/passkeys'],
      [404, authHost, '/auth/passkeys/registration/options', 'POST'],
      [404, authHost, '/auth/passkeys/authentication/options', 'POST'],
      [404, authHost, '/en/auth/passkeys/enroll'],
      [404, vaultHost, '/api/vault/unlock-passkeys/registration/options', 'POST'],
      [302, appHost, '/en/security/passkeys'],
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
      [404, appHost, '/api/auth/passkeys/11111111-1111-4111-8111-111111111111', 'PATCH'],
      [200, appHost, '/api/auth/google/11111111-1111-4111-8111-111111111111', 'DELETE'],
      [200, appHost, '/api/auth/totp', 'DELETE'],
      [200, appHost, '/api/auth/sessions/synthetic-session', 'DELETE'],
      [404, appHost, '/api/auth/sessions/synthetic-session', 'PUT'],
      [404, vaultHost, '/api/auth/device-approval/approve', 'POST'],
      [404, vaultHost, '/api/auth/recovery/password/complete', 'POST'],
      [200, vaultHost, '/api/auth/passkeys/recovery/request', 'POST', undefined, origins.vault],
      [200, vaultHost, '/api/auth/passkeys/recovery/verify', 'POST', undefined, origins.vault],
      [200, vaultHost, '/api/auth/passkeys/change/replace/checklist', 'POST', undefined, origins.vault],
      [403, vaultHost, '/api/auth/passkeys/recovery/request', 'POST', undefined, origins.auth],
      [404, appHost, '/api/auth/passkeys/recovery/request', 'POST', undefined, origins.app],
      [404, authHost, '/auth/passkeys/recovery/verify', 'POST', undefined, origins.auth],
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
      ['/api/auth/sessions', 'app'],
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
                  policy: incoming.headersDistinct['content-security-policy']?.[0],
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

it('applies the appropriate session policy to documents and keeps assets outside that policy', async () => {
  const application = {
    createApp:
      ({ requiresSession, surface }: Parameters<ApplicationModule['createApp']>[0]): RequestHandler =>
      (request, response) =>
        response.json({ surface, requiresSession: requiresSession?.(request.path) }),
    clientDirectory: '/synthetic/browser',
  };
  const gateway = createGatewayApp({
    api,
    origins,
    authApplication: application,
    accountApplication: application,
    vaultApplication: application,
    auth: { middleware: [initializeDocument] },
  });
  const server = gateway.listen(0, '127.0.0.1');

  await once(server, 'listening');

  try {
    const port = (server.address() as AddressInfo).port;

    for (const [surface, path, requiresSession] of [
      ['auth', '/en/auth/sign-in', false],
      ['app', '/es', true],
      ['app', '/en/security/password', true],
      ['app', '/en/unknown', false],
      ['vault', '/es/vault/unlock', true],
      ['vault', '/en/household/invite', false],
      ['vault', '/es/household/expenses/detail', true],
      ['vault', '/en/household/settings/backup', true],
      ['vault', '/es/household/expenses/detail/private-id', false],
      ['vault', '/en/unknown', false],
      ['vault', '/en/main.js', false],
    ] as const) {
      const result = await hostRequest(port, new URL(origins[surface]).host, path);

      expect(result.status).toBe(200);
      expect(result.headers['x-fixture-initialized']).toBe(path.endsWith('.js') ? undefined : 'yes');
      expect(JSON.parse(result.body)).toEqual({ surface, requiresSession });
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('hands signed-in auth visitors off only to allowed localized account or vault documents', async () => {
  const session: AuthSnapshot = {
    authenticated: true,
    access: 'full',
    user: { id: 'synthetic', email: null, emailVerified: true },
    method: 'passkey',
    nextStep: null,
  };
  const application = { createApp: () => apiResponse, clientDirectory: '/synthetic/browser' };
  const server = createGatewayApp({
    api,
    origins,
    authApplication: application,
    auth: { middleware: [], snapshot: () => session },
  }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  try {
    const port = (server.address() as AddressInfo).port;
    const request = (path: string) => hostRequest(port, authHost, path);

    for (const [query, target] of [
      ['?returnTo=%2Fsecurity%2Fpasskeys', '/es/security/passkeys'],
      ['?returnTo=%2Fes%2Fvault%2Funlock', '/es/vault/unlock'],
      ['?returnTo=%2Fhousehold%2Fexpenses%2Fedit', '/es/household/expenses/edit'],
      ['?returnTo=%2Fhousehold%2Fsettings%2Fpeople%2Fprivate-id', '/es/home'],
      ['?returnTo=https%3A%2F%2Fforeign.example.test', '/es/home'],
      ['?returnTo%5B%5D=%2Fvault', '/es/home'],
      ['?returnTo=%2Faccount', '/es/account'],
      ['', '/es/home'],
    ]) {
      const result = await request(`/es/auth/sign-in/password${query}`);

      expect(result.status).toBe(302);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.headers.location).toBe(`/handoff/send?${new URLSearchParams({ lang: 'es', returnTo: target })}`);
    }

    for (const [query, destination] of [
      ['?returnTo=/es/vault/unlock&to=app', 'vault'],
      ['?returnTo=/es/vault/passkeys&to=app', 'vault'],
      ['?returnTo=/es/household/settings/delete&to=app', 'vault'],
      ['?returnTo=/es/household/settings/people/private-id&to=app', 'app'],
      ['?returnTo=/es/security/passkeys&to=vault', 'app'],
      ['?to=vault', 'vault'],
      ['?returnTo=https://foreign.example.test&to=app', 'app'],
    ] as const) {
      const result = await request(`/handoff/send${query}`);

      expect(result.status).toBe(200);
      expect(result.body).toContain(`<meta name="peer-origin" content="${origins[destination]}">`);
      expect(result.body).toContain(`<meta name="handoff-target" content="${destination}">`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('redirects handoff navigation only to the configured peer', async () => {
  const server = createGatewayApp({ api, origins }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  try {
    const port = (server.address() as AddressInfo).port;
    const cases = [
      [
        authHost,
        '/handoff/send?lang=es&returnTo=/es/vault',
        origins.vault,
        '/handoff/start',
        {
          lang: 'es',
          returnTo: '/es/vault',
        },
      ],
      [
        authHost,
        '/handoff/send?to=https://foreign.example.test',
        origins.app,
        '/handoff/start',
        {
          lang: 'en',
          returnTo: '',
        },
      ],
      [
        appHost,
        '/handoff/send?lang=es&returnTo=/es/account&to=vault',
        origins.auth,
        '/handoff/send',
        {
          lang: 'es',
          to: 'app',
          returnTo: '/es/account',
        },
      ],
      [
        vaultHost,
        '/handoff/send?returnTo[]=unsafe',
        origins.auth,
        '/handoff/send',
        {
          lang: 'en',
          to: 'vault',
          returnTo: '',
        },
      ],
      [authHost, '/handoff/return?lang=es&to=vault', origins.vault, '/handoff/return', { lang: 'es' }],
      [authHost, '/handoff/return?to=https://foreign.example.test', origins.app, '/handoff/return', { lang: 'en' }],
    ] as const;

    for (const [host, path, origin, destination, query] of cases) {
      const result = await hostRequest(port, host, path);

      expect(result.status).toBe(303);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.headers.location).toBe(`${origin}${destination}?${new URLSearchParams(query)}`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('returns vault-origin handoffs only to their named account surface', async () => {
  const server = createGatewayApp({ api, origins }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;

  try {
    for (const [destination, host] of [
      ['auth', authHost],
      ['app', appHost],
    ]) {
      for (const phase of ['start', 'return']) {
        const document = await hostRequest(port, host, `/handoff/${phase}?from=vault&lang=es`);

        expect(document.status).toBe(200);
        expect(document.body).toContain(`name="handoff-target" content="${destination}"`);
        expect(document.body).toContain(`name="peer-origin" content="${origins.vault}"`);
      }

      const toVault = await hostRequest(port, host, '/handoff/send?from=vault&lang=es');

      expect(toVault.headers.location).toBe(`${origins.vault}/handoff/send?lang=es&from=vault&to=${destination}`);

      const issue = await hostRequest(port, vaultHost, `/handoff/send?from=vault&to=${destination}`);
      const back = await hostRequest(port, vaultHost, `/handoff/return?from=vault&to=${destination}&lang=es`);

      expect(issue.status).toBe(200);
      expect(issue.body).toContain(`name="peer-origin" content="https://${host}"`);
      expect(back.headers.location).toBe(`https://${host}/handoff/return?lang=es&from=vault`);
    }

    const fallback = await hostRequest(port, vaultHost, '/handoff/return?from=vault');

    expect(fallback.headers.location).toBe(`${origins.app}/handoff/return?lang=en&from=vault`);

    const ordinary = await hostRequest(port, authHost, '/handoff/start');

    expect(ordinary.status).toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  ['en', 'One moment…'],
  ['es', 'Un momento…'],
])('serves a localized handoff canvas in %s with no storage or referrer', async (lang, heading) => {
  const server = createGatewayApp({ api, origins }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;

  try {
    const page = await hostRequest(port, vaultHost, `/handoff/start?lang=${lang}`);

    expect(page).toMatchObject({
      status: 200,
      headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
    });
    expect(page.headers['content-security-policy']).toMatch(/style-src 'self' 'nonce-/);
    expect(page.body).toContain(`<html lang="${lang}">`);
    expect(page.body).toContain(`<title>${heading} · Nive</title>`);
    expect(page.body).toContain(`<p class="sr-only" role="status">${heading}</p>`);
    expect(page.body).toContain(`<meta name="auth-origin" content="${origins.auth}">`);
    expect(page.body).not.toMatch(/<(?:a|h1|progress|picture|img|svg)\b/);
    expect(page.body).toContain('href="/handoff/entry.css"');
    const nonce = String(page.headers['content-security-policy']).match(/'nonce-([^']+)'/)?.[1];

    expect(nonce).toBeDefined();
    expect(page.body).toContain(`<script nonce="${nonce}">`);
    expect(page.body).not.toMatch(/<style|\son\w+=/);

    const css = await hostRequest(port, vaultHost, '/handoff/entry.css');

    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toContain('text/css');
    expect(css.body).toContain('@media (prefers-color-scheme: dark)');
    expect(css.body).toContain('background: var(--canvas)');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
});
