/* eslint-disable max-lines -- Host routing and shared middleware are verified together. */
import { IncomingMessage, ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Socket, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

import { AuthHttpError, HttpError, httpErrorHandler, initializeObservability } from '@visomi-stack/web-backend-shared';
import express, { Router, type RequestHandler, type Request, type Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import type { ApiModule, EmbeddedAuthentication } from './api-module';
import { createGatewayApp } from './app';
import { pageErrors } from './page-errors';
import { loadSite } from './site-module';

function dispatch(
  app: ReturnType<typeof createGatewayApp>,
  path: string,
  inspectHeaders?: (headers: ReturnType<ServerResponse['getHeaders']>) => void,
  host?: string,
  method = 'GET',
) {
  const request = new IncomingMessage(new Socket()) as Request;
  const response = new ServerResponse(request);

  request.method = method;
  request.url = path;

  if (host) {
    request.headers.host = host;
    request.rawHeaders = ['Host', host];
  }

  return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    vi.spyOn(response, 'end').mockImplementation((chunk?: unknown) => {
      inspectHeaders?.(response.getHeaders());
      Object.defineProperty(response, 'writableFinished', { value: true });
      response.emit('finish');
      const css = String(response.getHeader('content-type')).startsWith('text/css');
      const body = chunk && (css ? String(chunk) : JSON.parse(String(chunk)));

      resolve({ status: response.statusCode, body });

      return response;
    });
    app(request, response as Response, reject);
  });
}

function apiFixture(handler: RequestHandler = (request, response) => response.json({ path: request.path })) {
  return {
    vaultApiVersion: 1,
    createApp: vi.fn<ApiModule['createApp']>(() => handler),
    authConfig: vi.fn(),
    createAuthentication: vi.fn(),
  } satisfies ApiModule;
}

const authPage: RequestHandler = (_request, response) => response.json({ rendered: true });
const renderAuth = () => authPage;

describe('gateway composition', () => {
  it.each([false, true])('supplies the vault origin with split origins: %s', async (split) => {
    const origins = split
      ? {
          site: 'https://www.example.test',
          auth: 'https://auth.example.test',
          app: 'https://app.example.test',
          vault: 'https://vault.example.test',
        }
      : undefined;
    const site = {
      handler: vi.fn((_request: Request, response: Response) => response.json({ rendered: true })),
      clientDirectory: '/synthetic/site/client',
    };
    const auth = { middleware: [], snapshot: vi.fn() };
    const authApplication = {
      clientDirectory: '/synthetic/auth/browser',
      createApp: renderAuth,
    };
    const app = createGatewayApp({ api: apiFixture(), site, auth, authApplication, origins });

    await dispatch(app, '/', undefined, split ? 'www.example.test' : undefined);

    expect(site.handler).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), expect.anything(), {
      authOrigin: origins?.auth,
      siteOrigin: origins?.site,
      vaultOrigin: origins?.vault,
    });

    if (!split) {
      return;
    }

    const signInMethods = await dispatch(app, '/es/auth/sign-in/other', undefined, 'auth.example.test');
    const signUpMethods = await dispatch(app, '/es/auth/sign-up/other', undefined, 'auth.example.test');
    const stylesheet = await dispatch(app, '/handoff/entry.css', undefined, 'vault.example.test');

    expect(signInMethods.body).toEqual({ rendered: true });
    expect(signUpMethods.body).toEqual({ rendered: true });
    expect(auth.snapshot).toHaveBeenCalledOnce();
    expect(String(stylesheet.body)).toContain('min-height: 3rem');
  });

  it('serves disabled visitor configuration and mounts its optional gateway router', async () => {
    const api = apiFixture();
    const disabled = await dispatch(createGatewayApp({ api }), '/telemetry/visits/config');
    const router = Router();

    router.get('/config', (_request, response) => response.json({ enabled: true }));
    const visits = { router, summary: vi.fn(), close: vi.fn() };
    const enabled = await dispatch(createGatewayApp({ api, visits }), '/telemetry/visits/config');

    expect(disabled.body).toEqual({ enabled: false });
    expect(enabled.body).toEqual({ enabled: true });
  });

  it('passes vault dependencies only to supporting APIs and preserves authentication for older artifacts', async () => {
    const legacy = Router();

    legacy.get('/auth/session', (_request, response) => response.json({ authenticated: true }));
    const oldApi = { ...apiFixture(legacy), vaultApiVersion: undefined };

    const backupObjects = { get: vi.fn(), put: vi.fn(), delete: vi.fn(), close: vi.fn() };
    const existing = createGatewayApp({ api: oldApi, auth: { middleware: [] }, backupObjects });

    await expect(dispatch(existing, '/api/auth/session')).resolves.toMatchObject({ status: 200 });

    await expect(dispatch(existing, '/api/vault/policy')).resolves.toMatchObject({ status: 404 });

    expect(oldApi.createApp).toHaveBeenCalledWith(expect.not.objectContaining({ backupObjects }));

    const api = apiFixture();

    createGatewayApp({ api, backupObjects });
    expect(api.createApp).toHaveBeenCalledWith(expect.objectContaining({ basePath: '/api', backupObjects }));
  });
  it('serves packaged public branding without authentication, cookies or website fallbacks', async () => {
    const authenticate = vi.fn<RequestHandler>((_request, _response, next) =>
      next(new Error('synthetic_auth_unavailable')),
    );
    const renderSite = vi.fn<RequestHandler>((_request, response) => {
      response.send('synthetic_site');
    });
    const server = createGatewayApp({
      api: apiFixture(),
      auth: { middleware: [authenticate] },
      site: { clientDirectory: '/synthetic/unused', handler: renderSite },
      staticDirectory: fileURLToPath(new URL('../../../../dist/apps/web/gateway/static/', import.meta.url)),
    }).listen(0, '127.0.0.1');

    await once(server, 'listening');

    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const logo = `${origin}/static/brand/email/v3/nive.png`;

    try {
      const response = await fetch(logo);

      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('image/png');
      expect(response.headers.get('cache-control')).toContain('immutable');
      expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      expect(response.headers.get('set-cookie')).toBeNull();
      const image = await response.arrayBuffer();

      expect(image.byteLength).toBeGreaterThan(0);
      const unchanged = await fetch(logo, {
        headers: { 'if-none-match': response.headers.get('etag')!, 'cache-control': 'max-age=0' },
      });

      expect(unchanged.status).toBe(304);
      for (const path of [
        '/static',
        '/static/brand/',
        '/static/missing.png',
        '/static/.env',
        '/static/%2e%2e%2fpackage.json',
        '/static/source.map',
      ]) {
        const missing = await fetch(origin + path);

        expect(missing.status).toBe(404);
        expect(missing.headers.get('cache-control')).toBe('no-store');
        expect(missing.headers.get('set-cookie')).toBeNull();

        await expect(missing.json()).resolves.toEqual({ error: 'not_found' });
      }
      const unsupported = await fetch(logo, { method: 'POST' });

      expect(unsupported.status).toBe(404);
      const malformed = await fetch(`${origin}/static/%zz`);

      expect(malformed.status).toBe(400);

      await expect(malformed.json()).resolves.toEqual({ error: 'request_invalid' });

      expect(authenticate).not.toHaveBeenCalled();
      expect(renderSite).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();

      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });

  it.each([undefined, { middleware: [(_request: Request, _response: Response, next: () => void) => next()] }])(
    'renders an unavailable context when the host has no snapshot integration',
    async (auth) => {
      const application = {
        clientDirectory: '/synthetic/app/browser',
        createApp:
          (options: { authContext?: (request: Request) => unknown }) => (request: Request, response: Response) =>
            response.json(options.authContext?.(request)),
      };
      const result = await dispatch(
        createGatewayApp({ api: apiFixture(), auth, accountApplication: application }),
        '/en/auth/sign-in',
      );

      expect(result.body).toEqual({ available: false, session: null });
    },
  );
  it('passes the current public snapshot to Angular and scopes Google policy to its documents', async () => {
    const snapshot = { authenticated: false, user: null, access: 'anonymous' as const, method: null, nextStep: null };
    const auth: EmbeddedAuthentication = {
      middleware: [(_request, _response, next) => next()],
      googleEnabled: true,
      snapshot: vi.fn(() => snapshot),
    };
    const application = {
      clientDirectory: '/synthetic/app/browser',
      createApp: vi.fn(
        (options: { authContext?: (request: Request) => unknown }) => (request: Request, response: Response) =>
          response.json(options.authContext?.(request)),
      ),
    };
    const app = createGatewayApp({
      api: apiFixture(),
      auth,
      authApplication: application,
      origins: {
        site: 'https://www.example.test',
        auth: 'https://auth.example.test',
        app: 'https://app.example.test',
        vault: 'https://vault.example.test',
      },
    });
    const documentHeaders = vi.fn();
    const rendered = await dispatch(app, '/en/auth/reauthenticate', documentHeaders, 'auth.example.test');

    expect(rendered.body).toEqual({ available: true, session: snapshot });
    expect(auth.snapshot).toHaveBeenCalledOnce();
    expect(documentHeaders.mock.calls[0][0]['content-security-policy']).toContain('accounts.google.com');
    const apiHeaders = vi.fn();

    await dispatch(app, '/api/', apiHeaders, 'vault.example.test');

    expect(apiHeaders.mock.calls[0][0]['content-security-policy']).not.toContain('accounts.google.com');
  });
  it('serves a silent disabled configuration without entering authentication', async () => {
    const authenticate = vi.fn<RequestHandler>();
    const inspect = vi.fn();
    const result = await dispatch(
      createGatewayApp({
        api: apiFixture(),
        auth: {
          middleware: [authenticate],
        },
      }),
      '/telemetry/config',
      inspect,
    );

    expect(result).toEqual({ status: 200, body: { enabled: false } });
    expect(inspect.mock.calls[0][0]['cache-control']).toBe('no-store');
    expect(authenticate).not.toHaveBeenCalled();
  });
  it.each(['/main.js.map', '/main.js%2Emap'])('keeps source maps private for %s', async (path) => {
    const handler = vi.fn<RequestHandler>();
    const result = await dispatch(
      createGatewayApp({
        api: apiFixture(),
        site: {
          handler,
          clientDirectory: '/synthetic/client',
        },
      }),
      path,
    );

    expect(result).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['/en/%zz', '/en/%', '/api/%E0%A4%A'])('rejects malformed path encoding for %s', async (path) => {
    const authenticate = vi.fn<RequestHandler>();
    const handler = vi.fn<RequestHandler>();
    const result = await dispatch(
      createGatewayApp({
        api: apiFixture(handler),
        auth: { middleware: [authenticate] },
        accountApplication: { createApp: () => handler, clientDirectory: '/synthetic/app/browser' },
        site: { handler, clientDirectory: '/synthetic/site/client' },
      }),
      `${path}?private=SYNTHETIC_PRIVATE_QUERY`,
    );

    expect(result).toEqual({ status: 400, body: { error: 'request_invalid' } });
    expect(authenticate).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('accepts an encoded literal percent without decoding it twice', async () => {
    const result = await dispatch(createGatewayApp({ api: apiFixture() }), '/api/%25');

    expect(result).toEqual({ status: 200, body: { path: '/%25' } });
  });

  it('mounts browser intake before the API', async () => {
    const context = vi.fn<RequestHandler>((_request, _response, next) => next());
    const router = Router();

    router.get('/config', (_request, response) => response.json({ enabled: true }));
    const result = await dispatch(
      createGatewayApp({ api: apiFixture(), browserTelemetry: { context, router } }),
      '/telemetry/config',
    );

    expect(result).toEqual({ status: 200, body: { enabled: true } });
    expect(context).toHaveBeenCalledOnce();
  });

  it('mounts Angular after authentication with the host runtime and preserves its localized URL', async () => {
    const auth = {
      middleware: [
        (_request: Request, response: Response, next: () => void) => {
          response.locals.initialized = true;
          next();
        },
      ],
    };
    const handler = vi.fn<RequestHandler>((request, response, next) => {
      if (request.path.endsWith('/missing')) {
        next();

        return;
      }

      response.json({ path: request.path, initialized: response.locals.initialized });
    });
    const application = { createApp: vi.fn(() => handler), clientDirectory: '/synthetic/app/browser' };
    const siteHandler = vi.fn<RequestHandler>((_request, response) => response.json({ page: 'site' }));
    const app = createGatewayApp({
      api: apiFixture(),
      accountApplication: application,
      auth,
      site: { handler: siteHandler, clientDirectory: '/synthetic/site/client' },
    });
    const inspect = vi.fn();
    const rendered = await dispatch(app, '/es/', inspect);

    expect(rendered).toEqual({ status: 200, body: { path: '/es/', initialized: true } });
    expect(inspect.mock.calls[0][0]['content-security-policy']).toContain("'nonce-");
    expect(application.createApp).toHaveBeenCalledExactlyOnceWith({
      authContext: expect.any(Function),
      requiresSession: expect.any(Function),
      observability: undefined,
      errorMode: 'inherited',
      helmetMode: 'inherited',
    });
    const missing = await dispatch(app, '/es/missing');

    expect(missing).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(siteHandler).not.toHaveBeenCalled();
    const publicPage = await dispatch(app, '/');

    expect(publicPage).toEqual({ status: 200, body: { page: 'site' } });
    expect(handler).toHaveBeenCalledTimes(2);
    const manifest = await dispatch(app, '/es/ngsw.json');

    expect(manifest).toEqual({ status: 200, body: { path: '/es/ngsw.json' } });
    handler.mockImplementation((_request, _response, next) => next(new Error('SYNTHETIC_PRIVATE_ANGULAR_FAILURE')));
    const failed = await dispatch(app, '/en/');

    expect(failed).toEqual({ status: 500, body: { error: 'internal_error' } });
  });
  it('mounts public middleware after reserved routes and sanitizes its failures', async () => {
    const handler = vi.fn<RequestHandler>((_request, response) => response.json({ page: 'synthetic_site' }));
    const site = { handler, clientDirectory: '/synthetic/missing/client' };
    const api = apiFixture((_request, _response, next) => next());
    const app = createGatewayApp({ api, site });

    for (const path of ['/api/missing', '/app', '/es/missing']) {
      const result = await dispatch(app, path);

      expect(result).toEqual({ status: 404, body: { error: 'not_found' } });
    }
    expect(handler).not.toHaveBeenCalled();
    const rendered = await dispatch(app, '/');

    expect(rendered).toEqual({ status: 200, body: { page: 'synthetic_site' } });
    handler.mockImplementation((_request, _response, next) => next(new Error('synthetic_private_site_error')));
    const failed = await dispatch(app, '/');

    expect(failed).toEqual({ status: 500, body: { error: 'internal_error' } });
  });
  it('uses the supplied observability runtime for HTTP completion and forwards it to the API', async () => {
    const lines: string[] = [];
    const telemetry = initializeObservability({
      service: 'web-gateway',
      version: '0.0.1',
      destination: { write: (line) => lines.push(line) },
    });
    const api = apiFixture();

    try {
      await dispatch(createGatewayApp({ api, observability: telemetry }), '/api/');

      expect(lines.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({ event: 'http.request', outcome: 'success', status: 200 }),
      ]);
      expect(api.createApp).toHaveBeenCalledWith(expect.objectContaining({ observability: telemetry }));

      const invalid = await dispatch(
        createGatewayApp({ api, observability: telemetry }),
        '/en/%zz?private=SYNTHETIC_PRIVATE_QUERY',
      );

      expect(invalid).toEqual({ status: 400, body: { error: 'request_invalid' } });
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({ event: 'http.request', outcome: 'success', status: 200 }),
        expect.objectContaining({ event: 'http.request', outcome: 'rejected', status: 400 }),
      ]);
      expect(lines.join('')).not.toContain('SYNTHETIC_PRIVATE_QUERY');
      expect(lines.join('')).not.toContain('%zz');
    } finally {
      await telemetry.shutdown();
    }
  });
  it('mounts the injected API under /api without listening or installing authentication twice', async () => {
    const api = apiFixture();
    const authenticate = vi.fn<RequestHandler>();
    const auth = { middleware: [authenticate] };
    const app = createGatewayApp({ api, auth });
    const result = await dispatch(app, '/api/auth/session');

    expect(result).toEqual({ status: 200, body: { path: '/auth/session' } });
    expect(authenticate).not.toHaveBeenCalled();
    expect(api.createApp).toHaveBeenCalledExactlyOnceWith({
      basePath: '/api',
      surface: undefined,
      authMode: 'managed',
      errorMode: 'inherited',
      helmetMode: 'inherited',
      auth,
      observability: undefined,
    });
    expect(api.createAuthentication).not.toHaveBeenCalled();
  });

  it('exposes account-change mutations on the three configured hosts and the assertion bridge only on Vault', async () => {
    const origins = {
      site: 'https://www.example.test',
      auth: 'https://auth.example.test',
      app: 'https://app.example.test',
      vault: 'https://vault.example.test',
    };
    const api = apiFixture();
    const app = createGatewayApp({ api, origins });
    const host = (surface: keyof typeof origins) => new URL(origins[surface]).host;
    const status = async (surface: keyof typeof origins, path: string, method = 'POST') => {
      const prefix = surface === 'auth' ? '' : '/api';
      const result = await dispatch(app, `${prefix}/auth/change-proof/${path}`, undefined, host(surface), method);

      return result.status;
    };

    for (const surface of ['auth', 'app', 'vault'] as const) {
      for (const path of ['start', 'verify', 'cancel']) {
        await expect(status(surface, path)).resolves.toBe(200);

        await expect(status(surface, path, 'GET')).resolves.toBe(404);
      }
      for (const path of ['launch', 'options', 'verify']) {
        await expect(status(surface, `vault/${path}`)).resolves.toBe(surface === 'vault' ? 200 : 404);
      }

      await expect(status(surface, 'vault/unknown')).resolves.toBe(404);
    }

    await expect(status('site', 'start')).resolves.toBe(404);
  });

  it('leaves missing authentication to the API boundary and returns fixed 404s elsewhere', async () => {
    const api = apiFixture();
    const app = createGatewayApp({ api });

    const missing = await dispatch(app, '/');
    const mounted = await dispatch(app, '/api/');

    expect(missing).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(mounted).toEqual({ status: 200, body: { path: '/' } });
    expect(api.createApp).toHaveBeenCalledWith(expect.objectContaining({ auth: undefined, authMode: 'managed' }));
  });

  it('sets proxy trust only from explicit configuration', () => {
    expect(createGatewayApp({ api: apiFixture() }).get('trust proxy')).toBe(false);
    expect(createGatewayApp({ api: apiFixture(), trustProxy: ['127.0.0.1'] }).get('trust proxy')).toEqual([
      '127.0.0.1',
    ]);
  });

  it('uses only the nearest forwarded address under an explicit single-hop policy', async () => {
    const api = apiFixture((request, response) => response.json({ ip: request.ip, secure: request.secure }));
    const server = createGatewayApp({ api, trustProxy: 1 }).listen(0, '127.0.0.1');

    await once(server, 'listening');

    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`, {
        headers: { 'x-forwarded-for': '198.51.100.25, 192.0.2.17', 'x-forwarded-proto': 'https' },
      });
      const body = await response.json();

      expect(body).toEqual({ ip: '192.0.2.17', secure: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sanitizes failures from the mounted API', async () => {
    const api = apiFixture((_request, _response, next) => next(new Error('SYNTHETIC_PRIVATE_FAILURE')));

    const result = await dispatch(createGatewayApp({ api }), '/api/');

    expect(result).toEqual({
      status: 500,
      body: { error: 'internal_error' },
    });
  });

  it.each([
    new HttpError(422, 'request_invalid', 'Check the supplied fields.', { fields: ['label'] }),
    new AuthHttpError(401, 'authentication_required'),
    new AuthHttpError(403, 'access_denied'),
  ])('handles explicit public errors delegated by the API', async (error) => {
    const api = apiFixture((_request, _response, next) => next(error));
    const result = await dispatch(createGatewayApp({ api }), '/api/');

    expect(result).toEqual({
      status: error.status,
      body: {
        error: error.code,
        ...(error.publicMessage === undefined ? {} : { message: error.publicMessage }),
        ...(error.body === undefined ? {} : { body: error.body }),
      },
    });
  });

  it('handles errors raised in the host authentication chain for app pages', async () => {
    const error = new AuthHttpError(403, 'access_denied');
    const auth = { middleware: [(_request, _response, next) => next(error)] } as EmbeddedAuthentication;
    const api = apiFixture();
    const application = { createApp: () => vi.fn(), clientDirectory: '/synthetic/app/browser' };
    const result = await dispatch(createGatewayApp({ api, auth, accountApplication: application }), '/en/');

    expect(result).toEqual({ status: 403, body: { error: 'access_denied' } });
  });

  it('serves localized document errors from the compiled site and preserves JSON contracts', async () => {
    const site = await loadSite(new URL('../../../../dist/apps/web/site/server/entry.mjs', import.meta.url));
    const app = createGatewayApp({
      api: apiFixture((_request, _response, next) => next(new HttpError(422, 'request_invalid'))),
      site,
      trustProxy: ['127.0.0.1'],
      auth: { middleware: [(_request, _response, next) => next()] },
      accountApplication: {
        clientDirectory: '/synthetic/app/browser',
        createApp: () => errorPageApp,
      },
    });
    const server = app.listen(0, '127.0.0.1');

    await once(server, 'listening');

    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { accept: 'text/html' };

    try {
      for (const [path, status, title] of [
        ['/es/401', 401, 'Debes iniciar sesión'],
        ['/en/418', 418, 'Could not open this page'],
        ['/es/422', 422, 'No pudimos procesar la solicitud'],
        ['/es/500', 500, 'Algo salió mal'],
        ['/es/502', 502, 'No pudimos conectarnos con el servicio'],
        ['/es/599', 599, 'No pudimos cargar esta página'],
        ['/es/system-errors/422/index.html', 404, 'Página no encontrada'],
        ['/es//system-errors/422/index.html', 404, 'Página no encontrada'],
      ] as const) {
        const response = await fetch(`${origin + path}?private=SYNTHETIC_PRIVATE_QUERY`, { headers });
        const html = await response.text();

        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('vary')).toContain('Accept');
        expect(html).toContain(path.startsWith('/en/') ? '<html lang="en"' : '<html lang="es"');
        expect(html).toContain(title);
        expect(html).not.toContain('SYNTHETIC_PRIVATE');
      }

      const api = await fetch(`${origin}/api/`, { headers });

      expect(api.status).toBe(422);

      await expect(api.json()).resolves.toEqual({ error: 'request_invalid' });

      const json = await fetch(`${origin}/es/502`, { headers: { accept: 'application/json' } });

      expect(json.status).toBe(502);

      await expect(json.json()).resolves.toEqual({ error: 'synthetic_error' });

      const publicPage = await fetch(`${origin}/synthetic-missing/`, { headers });

      expect(publicPage.status).toBe(404);

      await expect(publicPage.text()).resolves.toContain('Page not found');
    } finally {
      server.closeAllConnections();

      await new Promise<void>((close) => server.close(() => close()));
    }
  });

  it('falls back to JSON when the compiled documents cannot be read', async () => {
    const request = { path: '/en/home', accepts: () => 'html' } as unknown as Request;
    const response = { set: vi.fn().mockReturnThis(), vary: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };

    await pageErrors('/synthetic/missing')(
      new HttpError(502, 'bad_gateway'),
      request,
      response as unknown as Response,
      vi.fn(),
    );

    expect(response.status).toHaveBeenCalledWith(502);
    expect(response.json).toHaveBeenCalledWith({ error: 'bad_gateway' });
  });

  it('closes an already started response when a document fails', async () => {
    const response = { headersSent: true, destroy: vi.fn() };

    await pageErrors('/synthetic/client')(
      new Error('synthetic_error'),
      {} as Request,
      response as unknown as Response,
      vi.fn(),
    );

    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'managed', 'inherited'] as const)(
    'respects gateway Helmet ownership for %s',
    async (helmetMode) => {
      const inspect = vi.fn();

      await dispatch(createGatewayApp({ api: apiFixture(), helmetMode }), '/', inspect);

      const headers = inspect.mock.calls[0][0];

      expect(headers['x-content-type-options']).toBe(helmetMode === 'inherited' ? undefined : 'nosniff');
    },
  );

  it('delegates errors and preserves policy when a parent owns both concerns', async () => {
    const parent = express();
    const inspect = vi.fn();
    const error = new HttpError(422, 'request_invalid', 'Check the supplied fields.');
    const api = apiFixture((_request, _response, next) => next(error));
    const errors = vi.fn((cause, request, response, next) => httpErrorHandler(cause, request, response, next));

    parent.use((_request, response, next) => {
      response.setHeader('Content-Security-Policy', "default-src 'none'");
      next();
    });
    parent.use(createGatewayApp({ api, errorMode: 'inherited', helmetMode: 'inherited' }));
    parent.use(errors);
    const result = await dispatch(parent, '/api/', inspect);

    expect(result).toEqual({ status: 422, body: { error: 'request_invalid', message: 'Check the supplied fields.' } });
    expect(errors).toHaveBeenCalledOnce();
    expect(errors.mock.calls[0][0]).toBe(error);
    expect(inspect.mock.calls[0][0]['content-security-policy']).toBe("default-src 'none'");
  });
});

const errorPageApp: RequestHandler = (request, _response, next) => {
  const status = Number(request.path.split('/').at(-1));

  next(status === 500 ? new Error('SYNTHETIC_PRIVATE_ERROR') : new HttpError(status, 'synthetic_error'));
};
