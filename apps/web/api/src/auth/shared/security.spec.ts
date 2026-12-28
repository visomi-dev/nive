import { createHmac } from 'node:crypto';

import type { Database } from '@visomi-stack/backend-db';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { describe, expect, it, vi } from 'vitest';

import { authService } from '../../../tests/support/injection';
import { persistenceGuards } from '../../db/router';

import { authConfig } from './config';
import { requireFull, type Principal } from './identity';
import { RequestLimitStore } from './request-limit-store';
import { csrf, rateLimit, requireFresh, requireRecoveryAuthentication } from './security';

const config = authConfig({
  origin: 'http://localhost',
  secret: 'synthetic-session-secret-with-32-bytes',
});

function limits(execute: Database['execute'], area?: Parameters<typeof rateLimit>[2]) {
  return rateLimit(authService(RequestLimitStore, { execute } as Database, config), config, area);
}

function invoke(middleware: RequestHandler, request: Partial<Request>, response = {} as Response) {
  return new Promise<Error | undefined>((resolve) =>
    middleware({ url: '/', ...request } as Request, response, (error) => resolve(error)),
  );
}

describe('authentication request protections', () => {
  it('allows preflight without accessing shared rate-limit storage', async () => {
    const execute = vi.fn();
    const result = await invoke(limits(execute), { method: 'OPTIONS' });

    expect(result).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it('uses the unknown-address bucket when no address is available', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [{ attempts: 1 }] });
    const result = await invoke(limits(execute), { method: 'POST' });

    expect(result).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['POST', 'http://localhost', 'token', undefined],
    ['POST', 'http://other.test', 'token', 'csrf_invalid'],
    ['POST', 'http://localhost', 'wrong', 'csrf_invalid'],
    ['POST', undefined, 'token', 'csrf_invalid'],
    ['GET', undefined, undefined, undefined],
  ])('checks the trusted origin and session token for %s', (method, origin, supplied, code) => {
    const next = vi.fn();
    const request = {
      method,
      session: { csrf: 'token' },
      get: (key: string) => ({ host: 'localhost', origin, 'x-csrf-token': supplied })[key],
    } as unknown as Request;

    csrf(config)(request, {} as Response, next);
    expect(next).toHaveBeenCalledOnce();
    expect(next.mock.calls[0][0]?.code).toBe(code);

    if (!code) {
      return;
    }

    expect(next.mock.calls[0][0]).toBeInstanceOf(AuthHttpError);
    expect(next.mock.calls[0][0].status).toBe(403);
  });

  it.each([61, 1001])('rejects exhaustion of shared PostgreSQL counters at %s hits', async (count) => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ attempts: count === 61 ? count : 1 }] })
      .mockResolvedValueOnce({ rows: [{ attempts: count }] });
    const response = { setHeader: vi.fn() } as unknown as Response;

    const error = await invoke(limits(execute), { method: 'POST', ip: 'synthetic-address' }, response);

    expect(execute).toHaveBeenCalledTimes(count === 61 ? 1 : 2);
    expect(error).toMatchObject({ code: 'rate_limited', status: 429 });
    expect(error).toBeInstanceOf(HttpError);
    expect(error).not.toBeInstanceOf(AuthHttpError);
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '60');
  });

  it.each(['auth', 'vault-address'] as const)(
    'isolates the %s address budget and shares the global ceiling',
    async (area) => {
      const counters = new Map<string, number>();
      const dialect = new PgDialect();
      const execute = vi.fn().mockImplementation(async (query: SQL) => {
        const key = dialect.sqlToQuery(query).params[0] as string;
        const attempts = (counters.get(key) ?? 0) + 1;

        counters.set(key, attempts);

        return { rows: [{ attempts }] };
      });
      const middleware = limits(execute, area);
      const other = limits(execute, area === 'auth' ? 'vault-address' : 'auth');
      const request = { method: 'GET', ip: '198.18.1.1' };
      const response = { setHeader: vi.fn() } as unknown as Response;

      for (let attempts = 0; attempts < 60; attempts++) {
        await expect(invoke(middleware, request)).resolves.toBeUndefined();
      }

      await expect(invoke(middleware, request, response)).resolves.toMatchObject({ status: 429 });

      await expect(invoke(other, request)).resolves.toBeUndefined();

      expect(counters.get('global')).toBe(61);
      expect(counters.size).toBe(3);
    },
  );

  it('fails closed if shared rate-limit storage is unavailable', async () => {
    const middleware = limits(vi.fn().mockRejectedValue(new Error('SYNTHETIC_PRIVATE_SQL')));

    const error = await invoke(middleware, { method: 'POST', ip: 'synthetic-address' });

    expect(error).toBeInstanceOf(Error);
  });

  it('rejects counter rollback and reset instead of exposing ways to bypass shared limits', () => {
    const store = authService(RequestLimitStore, {} as Database, config);

    expect(() => store.decrement()).toThrow('rate_limit_decrement_disabled');
    expect(() => store.resetKey()).toThrow('rate_limit_reset_disabled');
  });

  it('creates no maintenance timers and discards third-party diagnostics without client data', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      // An invalid synthetic store response triggers the library's diagnostic path.
      const execute = vi.fn().mockResolvedValue({ rows: [{ attempts: 0 }] });
      const result = await invoke(limits(execute), { method: 'POST', ip: 'SYNTHETIC_PRIVATE_ADDRESS' });

      expect(result).toBeUndefined();
      expect(errors).not.toHaveBeenCalled();
      expect(warnings).not.toHaveBeenCalled();
      expect(intervals).not.toHaveBeenCalled();
    } finally {
      intervals.mockRestore();
      errors.mockRestore();
      warnings.mockRestore();
    }
  });

  it('accepts fresh authentication and rejects anonymous, stale and future-dated assertions', () => {
    const user = { id: 'synthetic', credentialId: 'synthetic', authenticatedAt: Date.now() };

    expect(requireFresh(user, config)).toBe(user);
    expect(() => requireFresh(undefined, config)).toThrow('authentication_required');
    expect(() => requireFresh(undefined, config)).toThrow(AuthHttpError);
    expect(() => requireFresh({ ...user, authenticatedAt: NaN }, config)).toThrow('reauthentication_required');
    expect(() => requireFresh({ ...user, authenticatedAt: Date.now() + 60000 }, config)).toThrow(
      'reauthentication_required',
    );
  });
});

it('requires a fresh passkey or a verified second factor to recover a vault', () => {
  const user = { id: 'synthetic', authenticatedAt: Date.now() };

  expect(() => requireRecoveryAuthentication({ ...user, method: 'passkey' })).not.toThrow();
  expect(() => requireRecoveryAuthentication({ ...user, method: 'password', secondFactor: 'totp' })).not.toThrow();
  expect(() => requireRecoveryAuthentication({ ...user, method: 'google', secondFactor: 'email' })).not.toThrow();

  expect(() => requireRecoveryAuthentication({ ...user, method: 'google' })).toThrow('reauthentication_required');
  expect(() => requireRecoveryAuthentication({ ...user, method: 'password' })).toThrow('reauthentication_required');
  expect(() =>
    requireRecoveryAuthentication({
      ...user,
      authenticatedAt: Date.now() - 600_000,
      method: 'passkey',
    }),
  ).toThrow('reauthentication_required');
});

it.each([
  ['http://localhost', 'localhost', '/google/start', undefined],
  ['http://localhost', 'vault.localhost', '/google/start', 'csrf_invalid'],
  ['http://localhost', 'localhost', '/logout', undefined],
  ['http://other.localhost', 'localhost', '/google/start', 'csrf_invalid'],
  ['http://other.localhost', 'other.localhost', '/google/start', 'csrf_invalid'],
] as const)('checks the configured host and origin for %s %s %s', async (origin, host, path, code) => {
  const headers: Record<string, string> = { origin, host, 'x-csrf-token': 'synthetic' };
  const error = await invoke(csrf(config), {
    method: 'POST',
    path,
    session: { csrf: 'synthetic' } as Request['session'],
    get: ((key: string) => headers[key]) as Request['get'],
  });

  expect(error && 'code' in error ? error.code : undefined).toBe(code);
});

const principal = (id: string, level: Principal['level'] = 'full'): Principal => ({
  id,
  level,
  authenticatedAt: Date.now(),
  version: 1,
  method: 'password',
  email: null,
  emailVerified: true,
  secondFactor: 'totp',
});
const accountKey = (id: string, scope = 'vault-account') =>
  `${scope}:${createHmac('sha256', config.secret).update(`${scope}:`).update(id).digest('hex')}`;
const activityPath = '/tenants/synthetic/scopes/synthetic/domains/private-resources/sync/activity';
const activityHeaders: Record<string, string> = {
  host: 'localhost',
  origin: config.origin,
  'x-csrf-token': 'synthetic',
};
const activity: Partial<Request> = {
  method: 'POST',
  url: activityPath,
  path: activityPath,
  session: { csrf: 'synthetic' } as Request['session'],
  get: ((name: string) => activityHeaders[name]) as Request['get'],
};

function vaultLimits() {
  const counters = new Map<string, number>();
  const dialect = new PgDialect();
  const execute = vi.fn().mockImplementation(async (query: SQL) => {
    const key = dialect.sqlToQuery(query).params[0] as string;
    const attempts = (counters.get(key) ?? 0) + 1;

    counters.set(key, attempts);

    return { rows: [{ attempts }] };
  });
  const requestLimits = authService(RequestLimitStore, { execute } as unknown as Database, config);
  const router = Router();

  router.use(
    ...persistenceGuards({
      config,
      requestLimits,
      requireInitialized: (_request, _response, next) => next(),
      requireVerifiedSession: (request, _response, next) => {
        try {
          requireFull(request.user);
        } catch (error) {
          next(error);

          return;
        }

        next();
      },
    }),
  );

  const send = (request: Partial<Request> = {}) =>
    invoke(router, { method: 'GET', ip: '198.18.1.1', get: vi.fn(), ...request }, {
      set: vi.fn(),
      setHeader: vi.fn(),
    } as unknown as Response);

  return { counters, send };
}

it.each([
  ['vault-account', {}, 'vault-activity', activity],
  ['vault-activity', activity, 'vault-account', {}],
] as const)(
  'shares %s across sessions and addresses and isolates accounts and request types',
  async (scope, request, other, otherRequest) => {
    const { send, counters } = vaultLimits();
    const user = principal('synthetic-account-a');
    const otherUser = principal('synthetic-account-b');

    for (let hits = 0; hits < 60; hits++) {
      await expect(send({ ...request, user, sessionID: 'session-a' })).resolves.toBeUndefined();
    }

    await expect(send({ ...request, user, sessionID: 'session-b' })).resolves.toMatchObject({ status: 429 });

    await expect(send({ ...request, user, ip: '198.18.1.2' })).resolves.toMatchObject({ status: 429 });

    await expect(send({ ...request, user: otherUser })).resolves.toBeUndefined();

    await expect(send({ ...otherRequest, user })).resolves.toBeUndefined();

    expect(counters.get(accountKey(user.id, scope))).toBe(62);
    expect(counters.get(accountKey(otherUser.id, scope))).toBe(1);
    expect(counters.get(accountKey(user.id, other))).toBe(1);
    expect(counters.get('global')).toBe(62);
    expect(counters.has(user.id)).toBe(false);
  },
);

it('counts missing and partial vault sessions by address and keeps their authorization responses', async () => {
  const { send, counters } = vaultLimits();

  for (let hits = 0; hits < 56; hits++) {
    await expect(send()).resolves.toMatchObject({ status: 401, code: 'authentication_required' });
  }

  await expect(send(activity)).resolves.toMatchObject({ status: 401, code: 'authentication_required' });

  for (const level of ['unverified', 'recovery', 'enrollment'] as const) {
    await expect(send({ user: principal('synthetic-account', level) })).resolves.toMatchObject({
      status: 403,
      code: 'account_verification_required',
    });
  }

  await expect(send(activity)).resolves.toMatchObject({ status: 429 });

  await expect(send({ ip: '198.18.1.2' })).resolves.toMatchObject({ status: 401 });

  const user = principal('synthetic-account');

  expect(counters.has(accountKey(user.id))).toBe(false);
  expect(counters.has(accountKey(user.id, 'vault-activity'))).toBe(false);

  await expect(send({ user })).resolves.toBeUndefined();

  await expect(send({ ...activity, user })).resolves.toBeUndefined();

  expect(counters.get(accountKey(user.id))).toBe(1);
  expect(counters.get(accountKey(user.id, 'vault-activity'))).toBe(1);
  expect(counters.get('global')).toBe(63);
});

it('charges a connection when CSRF or cross-origin browser checks fail and keeps the shared global cap', async () => {
  const { send, counters } = vaultLimits();
  const user = principal('synthetic-account');

  await expect(send({ ...activity, user, get: vi.fn() })).resolves.toMatchObject({ status: 403, code: 'csrf_invalid' });

  await expect(
    send({
      user,
      get: vi.fn((name: string) => (name === 'sec-fetch-site' ? 'cross-site' : undefined)) as Request['get'],
    }),
  ).resolves.toMatchObject({ status: 403, code: 'csrf_invalid' });

  const addressKey = createHmac('sha256', config.secret).update('vault:198.18.1.1').digest('hex');

  expect([...counters]).toEqual([
    [addressKey, 2],
    ['global', 2],
  ]);

  counters.set('global', 1000);

  await expect(send({ user })).resolves.toMatchObject({ status: 429 });

  await expect(send({ ...activity, user })).resolves.toMatchObject({ status: 429 });

  expect(counters.get(accountKey(user.id))).toBe(1);
  expect(counters.get(accountKey(user.id, 'vault-activity'))).toBe(1);
  expect(counters.get('global')).toBe(1002);
});
