import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';

import { isSyncActivityRequest } from '@visomi-stack/shared-db';
import type * as BackendWeb from '@visomi-stack/web-backend-shared';
import type { Observability } from '@visomi-stack/web-backend-shared';
import {
  currentObservability,
  HttpError,
  httpErrorHandler,
  httpObservability,
  httpOperationFor,
  setHttpOperation,
} from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';
import express, { Router } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as AuthRouter from './auth/router';
import { createApp } from './app';
import { createAuthRouter } from './auth/router';
import type { AuthRuntime } from './auth/runtime';

vi.mock('@visomi-stack/web-backend-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof BackendWeb>();

  return {
    ...actual,
    currentObservability: vi.fn(),
    httpOperationFor: vi.fn(actual.httpOperationFor),
    setHttpOperation: vi.fn(actual.setHttpOperation),
    httpObservability: vi.fn(() => (_request: unknown, _response: unknown, next: () => void) => next()),
  };
});

vi.mock('./auth/router', async (importOriginal) => {
  const actual = await importOriginal<typeof AuthRouter>();

  return { ...actual, createAuthRouter: vi.fn(() => Router()), localAgentRouter: () => Router() };
});

vi.mock('./auth/passkeys/router', () => ({ createVaultPasskeyRouter: () => Router() }));

function dispatch(
  app: ReturnType<typeof createApp>,
  url: string,
  inspectHeaders?: (headers: ReturnType<ServerResponse['getHeaders']>) => void,
  method = 'GET',
) {
  const request = new IncomingMessage(new Socket());
  const response = new ServerResponse(request);

  request.method = method;
  request.url = url;

  return new Promise<{ status: number; body: unknown; poweredBy: unknown }>((resolve, reject) => {
    vi.spyOn(response, 'end').mockImplementation((chunk?: unknown) => {
      inspectHeaders?.(response.getHeaders());
      resolve({
        status: response.statusCode,
        body: chunk ? JSON.parse(String(chunk)) : undefined,
        poweredBy: response.getHeader('x-powered-by'),
      });

      return response;
    });
    app(request as Request, response as Response, reject);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(currentObservability).mockReturnValue(undefined);
});

describe('API composition', () => {
  it('hides assistant replies and their API contract when the assistant is disabled', async () => {
    vi.stubEnv('ASSISTANT_JOBS', undefined);

    try {
      const app = createApp();

      await expect(dispatch(app, '/assistant/jobs/synthetic/reply', undefined, 'POST')).resolves.toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });

      const { body } = await dispatch(app, '/openapi.json');

      expect(JSON.stringify(body)).not.toContain('assistant_replyToJob');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns 404 for document routes before authentication when storage is off', async () => {
    vi.stubEnv('DOCUMENT_STORAGE', undefined);

    try {
      const app = createApp();

      await expect(dispatch(app, '/documents', undefined, 'POST')).resolves.toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });

      await expect(dispatch(app, '/documents/synthetic/parts/1', undefined, 'PUT')).resolves.toMatchObject({
        status: 404,
      });

      const { body } = await dispatch(app, '/openapi.json');

      expect(JSON.stringify(body)).not.toContain('documents_start');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('describes the enabled document API including binary upload parts', async () => {
    vi.stubEnv('DOCUMENT_STORAGE', 'on');
    vi.stubEnv('PRIVATE_S3_ENDPOINT', undefined);

    try {
      const pass = (_request: Request, _response: Response, next: () => void) => next();
      const auth = {
        middleware: [pass],
        requireInitialized: pass,
        requireVerifiedSession: pass,
        config: {},
        controllers: { passkeys: {} },
        database: {},
      } as unknown as AuthRuntime;
      const { status, body } = await dispatch(createApp({ auth }), '/openapi.json');

      expect(status).toBe(200);
      expect(body).toMatchObject({
        paths: {
          '/documents/{id}/parts/{part}': {
            put: {
              requestBody: {
                content: {
                  'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
                },
              },
            },
          },
        },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['/vault/policy', '/example/cloud/policy'])(
    'leaves %s absent when authentication is unconfigured',
    async (path) => {
      const response = await dispatch(createApp(), path);

      expect(response).toEqual({ status: 404, body: { error: 'not_found' }, poweredBy: undefined });
    },
  );
  it.each([
    ['/', 200, { message: 'Hello API' }],
    ['/missing', 404, { error: 'not_found' }],
  ])('responds to %s without initializing telemetry or opening a port', async (url, status, body) => {
    const result = await dispatch(createApp(), url);

    expect(result).toEqual({ status, body, poweredBy: undefined });
    expect(httpObservability).not.toHaveBeenCalled();
  });

  it('uses explicitly supplied observability ahead of the current process runtime', () => {
    const supplied = {} as Observability;
    const current = {} as Observability;

    vi.mocked(currentObservability).mockReturnValue(current);
    createApp({ observability: supplied });
    expect(httpObservability).toHaveBeenCalledExactlyOnceWith(supplied, isSyncActivityRequest);
    expect(currentObservability).not.toHaveBeenCalled();
  });

  it('composes with an existing process runtime when none is supplied', () => {
    const current = {} as Observability;

    vi.mocked(currentObservability).mockReturnValue(current);
    createApp();
    expect(httpObservability).toHaveBeenCalledExactlyOnceWith(current, isSyncActivityRequest);
  });
  it.each([undefined, 'managed', 'inherited'] as const)(
    'respects explicit middleware ownership for %s',
    async (authMode) => {
      const installed = vi.fn((_request, _response, next) => next());
      const requireInitialized = vi.fn((_request, _response, next) => next());
      const auth = {
        middleware: [installed],
        requireInitialized,
        requireVerifiedSession: requireInitialized,
        config: {},
        controllers: { passkeys: {} },
        passkeys: {},
        database: {},
      } as unknown as AuthRuntime;
      const result = await dispatch(createApp({ auth, authMode }), '/');

      expect(result.status).toBe(200);
      expect(createAuthRouter).toHaveBeenCalledExactlyOnceWith(auth);
      expect(installed).toHaveBeenCalledTimes(authMode === 'inherited' ? 0 : 1);
    },
  );

  it.each([
    '/auth/passkeys/registration/options',
    '/auth/passkeys/authentication/verify',
    '/vault/unlock-passkeys/registration/options',
  ])('returns a 404 before authentication for %s', async (path) => {
    const reply = await dispatch(createApp(), path, undefined, 'POST');

    expect(reply).toMatchObject({ status: 404, body: { error: 'not_found' } });
  });

  it('fails closed for unconfigured authentication without constructing a database', async () => {
    const result = await dispatch(createApp(), '/auth/session');

    expect(result).toEqual({ status: 503, body: { error: 'authentication_unavailable' }, poweredBy: undefined });
  });
  it('trusts forwarded headers only for explicitly configured proxy addresses', () => {
    expect(createApp().get('trust proxy')).toBe(false);
    expect(createApp({ trustProxy: ['127.0.0.1'] }).get('trust proxy')).toEqual(['127.0.0.1']);
  });

  it.each([undefined, 'managed', 'inherited'] as const)(
    'keeps response ownership explicit for errorMode %s independently of authMode',
    async (errorMode) => {
      const parent = express();
      const errors = vi.fn((error, request, response, next) => httpErrorHandler(error, request, response, next));

      parent.use('/api', createApp({ authMode: 'inherited', errorMode }));
      parent.use(errors);
      const result = await dispatch(parent, '/api/auth/session');

      expect(result.status).toBe(503);
      expect(result.body).toEqual({ error: 'authentication_unavailable' });
      expect(errors).toHaveBeenCalledTimes(errorMode === 'inherited' ? 1 : 0);

      if (errorMode === 'inherited') {
        expect(HttpError.is(errors.mock.calls[0][0])).toBe(true);
      }
    },
  );

  it.each([undefined, 'managed', 'inherited'] as const)(
    'installs Helmet only for managed ownership, helmetMode %s',
    async (helmetMode) => {
      const parent = express();
      const inspect = vi.fn();

      parent.use((_request, response, next) => {
        response.setHeader('Content-Security-Policy', "default-src 'none'");
        next();
      });
      parent.use(createApp({ helmetMode }));
      const result = await dispatch(parent, '/', inspect);
      const headers = inspect.mock.calls[0][0];

      expect(result.status).toBe(200);

      if (helmetMode === 'inherited') {
        expect(headers['content-security-policy']).toBe("default-src 'none'");
        expect(headers['x-content-type-options']).toBeUndefined();
      } else {
        expect(headers['content-security-policy']).toContain("script-src 'self'");
        expect(headers['x-content-type-options']).toBe('nosniff');
      }
    },
  );
});

it('sets reviewed operations for matched methods and templates before authentication', async () => {
  const marker = 'SYNTHETIC_PRIVATE_PATH';
  const auth = {
    middleware: [(_req: Request, res: Response) => res.status(401).json({ error: 'authentication_required' })],
    config: {},
    controllers: { passkeys: {} },
    database: {},
    requireInitialized: vi.fn(),
    requireVerifiedSession: vi.fn(),
  } as unknown as AuthRuntime;
  const app = createApp({ auth, observability: {} as Observability });

  for (const [method, path, operation] of [
    ['HEAD', '/auth/session', 'auth.session.read'],
    ['PATCH', `/vault/unlock-passkeys/${marker}?value=${marker}`, 'vault.passkeys.rename'],
    ['GET', `/admin/observability/example?value=${marker}`, 'observability.example'],
    ['POST', `/vault/tenants/${marker}/scopes/${marker}/domains/${marker}/sync/push`, 'vault.sync.push'],
  ]) {
    const result = await dispatch(app, path, undefined, method);

    expect(result.status).toBe(401);
    expect(setHttpOperation).toHaveBeenLastCalledWith(expect.anything(), operation);
  }

  const unmatched = await dispatch(app, '/auth/session', undefined, 'POST');

  expect(unmatched.status).toBe(401);
  expect(setHttpOperation).toHaveBeenLastCalledWith(expect.anything(), 'api.unmatched');
});

it('uses the unmatched label when a contract has no reviewed operation', async () => {
  vi.mocked(httpOperationFor).mockReturnValueOnce(undefined);
  const app = createApp({ observability: {} as Observability });

  const result = await dispatch(app, '/');

  expect(result.status).toBe(200);
  expect(setHttpOperation).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'api.unmatched');
});
