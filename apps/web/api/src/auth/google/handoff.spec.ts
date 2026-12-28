import { createHash } from 'node:crypto';

import { DATABASE_POOL, type Database } from '@visomi-stack/backend-db';
import { afterEach, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

import { authInjector } from '../../../tests/support/injection';
import { SessionResponses } from '../sessions/response';
import { authConfig } from '../shared/config';
import * as identity from '../shared/identity';
import { SessionHandoff } from '../sessions/handoff';

import { GoogleController } from './controller';
import { Google } from './service';

const origin = 'https://vault.nive.example.test';
const mainOrigin = 'https://nive.example.test';
const appOrigin = 'https://app.nive.example.test';
const user = {
  id: 'synthetic-principal',
  method: 'password',
  level: 'full',
  version: 1,
  authenticatedAt: Date.now(),
} as identity.Principal;
const verifier = 'a'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');

function fixture(split: boolean, combined?: ReturnType<typeof vi.fn>, hasApp = split) {
  const config = authConfig({
    origin,
    authOrigin: split ? mainOrigin : undefined,
    appOrigin: hasApp ? appOrigin : undefined,
    secret: 'synthetic-session-secret-with-32-bytes',
  });
  const query = vi.fn();
  const send = vi.fn();
  const establish = vi.fn();
  const start = vi.fn();
  const complete = vi.fn().mockResolvedValue({ user });
  const emailComplete = vi.fn().mockResolvedValue({ user });
  const database = combined ? { select: () => ({ from: () => ({ where: () => ({ limit: combined }) }) }) } : {};
  const injector = authInjector(database as unknown as Database, config, [
    { provide: DATABASE_POOL, useValue: { query } },
    { provide: SessionResponses, useValue: { send, establish } },
    { provide: Google, useValue: { start, complete, emailComplete } },
  ]);

  return {
    controller: injector.get<GoogleController>(GoogleController),
    handoff: injector.get<SessionHandoff>(SessionHandoff),
    query,
    send,
    establish,
    start,
    complete,
    emailComplete,
  };
}

function exchange(from: string) {
  const request = {
    sessionID: 'synthetic-source-session',
    get: (header: string) => ({ origin: from, 'x-auth-locale': 'en' })[header as 'origin'],
  } as Request;
  const json = vi.fn();
  const cookie = vi.fn();
  const response = { json, cookie, status: vi.fn().mockReturnValue({ json }) } as unknown as Response;

  return { request, response, json, cookie };
}

afterEach(() => vi.restoreAllMocks());

it('stores only the digest and consumes against the source session and target-origin verifier', async () => {
  const { handoff, query } = fixture(true);
  const read = vi.spyOn(identity, 'readPrincipal').mockResolvedValueOnce(user).mockResolvedValueOnce(false);
  const code = await handoff.issue('synthetic-source-session', challenge);
  const key = query.mock.calls[0][1][0];

  expect(key).not.toContain(code);
  expect(query.mock.calls[0][0]).toContain("interval '60 seconds'");
  expect(query.mock.calls[0][1][1]).toContain('synthetic-source-session');
  query
    .mockResolvedValueOnce({ rows: [{ principal: user, sid: 'synthetic-source-session' }] })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ principal: user, sid: 'synthetic-source-session' }] });

  await expect(handoff.consume(code, verifier)).resolves.toEqual({ user, sourceSession: 'synthetic-source-session' });

  expect(query.mock.calls[1][0]).toContain('DELETE FROM auth_sessions');
  expect(query.mock.calls[1][1]).toEqual([key]);
  expect(read).toHaveBeenCalledWith({}, user);

  await expect(handoff.consume(code, verifier)).rejects.toMatchObject({ status: 401 });

  read.mockResolvedValueOnce(false);

  await expect(handoff.consume(code, verifier)).rejects.toMatchObject({ status: 401 });
});

it('accepts Google only on public auth when the hosts are split', async () => {
  const { controller, complete, emailComplete, start, send } = fixture(true);
  const main = exchange(mainOrigin);
  const vault = exchange(origin);
  const body = { flowId: 'synthetic-flow', idToken: 'synthetic-token' };

  await controller.startGoogle(main.request, main.response, { body: { intent: 'login' } });

  expect(start).toHaveBeenCalledOnce();

  await expect(
    controller.startGoogle(vault.request, vault.response, { body: { intent: 'login' } }),
  ).rejects.toMatchObject({ status: 403 });

  await expect(controller.completeGoogle(vault.request, vault.response, { body })).rejects.toMatchObject({
    status: 403,
  });

  const pending = { flowId: 'synthetic-email-flow', factor: 'email' };

  complete.mockResolvedValueOnce({ pending });

  await controller.completeGoogle(main.request, main.response, { body });

  expect(main.json).toHaveBeenLastCalledWith(pending);

  await controller.completeGoogle(main.request, main.response, { body });

  await controller.verifyGoogleEmail(main.request, main.response, {
    body: { flowId: pending.flowId, code: '123456' },
  });

  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledWith(main.request, main.response, user);

  const account = { flowId: 'synthetic-account-flow', factor: 'account', methods: { passkey: true, password: false } };

  emailComplete.mockResolvedValueOnce({ pending: account });

  await controller.verifyGoogleEmail(main.request, main.response, {
    body: { flowId: pending.flowId, code: '123456' },
  });

  expect(main.json).toHaveBeenLastCalledWith(account);
  expect(send).toHaveBeenCalledTimes(2);

  const standalone = fixture(false);

  await standalone.controller.completeGoogle(vault.request, vault.response, { body });

  expect(standalone.send).toHaveBeenCalledWith(vault.request, vault.response, user);
});

it('issues from public auth and exchanges on the vault or account host with distinct cookie signatures', async () => {
  const split = fixture(true);
  const standalone = fixture(false);
  const main = exchange(mainOrigin);
  const vault = exchange(origin);
  const app = exchange(appOrigin);
  const body = { code: 'b'.repeat(43), verifier };

  main.request.user = user;
  main.request.body = { challenge };

  await split.handoff.issueRequest(main.request, main.response);

  expect(main.json).toHaveBeenLastCalledWith({ handoffCode: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });

  main.request.body = body;
  vault.request.body = body;
  app.request.body = body;
  vault.request.isAuthenticated = (() => true) as Request['isAuthenticated'];
  vault.request.session = { csrf: 'synthetic-token' } as Request['session'];
  vi.spyOn(identity, 'readPrincipal').mockResolvedValue(user);
  split.query.mockResolvedValue({ rows: [{ principal: user, sid: 'synthetic-source-session' }] });

  await expect(split.handoff.exchangeRequest(main.request, main.response)).rejects.toMatchObject({ status: 403 });

  await expect(standalone.handoff.exchangeRequest(vault.request, vault.response)).rejects.toMatchObject({
    status: 403,
  });

  await split.handoff.exchangeRequest(vault.request, vault.response);

  await split.handoff.exchangeRequest(app.request, app.response);

  expect(vault.cookie).toHaveBeenCalledWith(
    '__Host-visomi.sid',
    expect.stringMatching(/^s:synthetic-source-session\.[^=]+$/),
    { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: expect.any(Number) },
  );
  expect(app.cookie).toHaveBeenCalledWith(
    '__Host-visomi.app',
    expect.stringMatching(/^s:synthetic-source-session\.[^=]+$/),
    { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: expect.any(Number) },
  );
  expect(app.cookie.mock.calls[0][1]).not.toBe(vault.cookie.mock.calls[0][1]);
  expect(split.establish).not.toHaveBeenCalled();
});

it('rejects handoff requests with an invalid origin, identity, or proof', async () => {
  const split = fixture(true);
  const standalone = fixture(false);
  const main = exchange(mainOrigin);
  const vault = exchange(origin);

  main.request.user = user;
  vault.request.user = user;

  await expect(standalone.handoff.issueRequest(main.request, main.response)).rejects.toMatchObject({ status: 403 });

  await expect(split.handoff.issueRequest(vault.request, vault.response)).rejects.toMatchObject({ status: 403 });

  await expect(split.handoff.issueRequest(main.request, main.response)).rejects.toMatchObject({ status: 400 });

  main.request.body = { challenge, target: 'https://foreign.example.test' };

  await expect(split.handoff.issueRequest(main.request, main.response)).rejects.toMatchObject({ status: 403 });

  expect(split.query).not.toHaveBeenCalled();

  main.request.user = { ...user, level: 'unverified' };
  main.request.body = { challenge };

  await expect(split.handoff.issueRequest(main.request, main.response)).rejects.toMatchObject({ status: 403 });

  await expect(split.handoff.exchangeRequest(vault.request, vault.response)).rejects.toMatchObject({ status: 400 });

  vault.request.user = { ...user, id: 'other-synthetic-principal' };
  vault.request.body = { code: 'b'.repeat(43), verifier };
  vi.spyOn(identity, 'readPrincipal').mockResolvedValue(user);
  split.query.mockResolvedValueOnce({ rows: [{ principal: user, sid: 'synthetic-source-session' }] });

  await expect(split.handoff.exchangeRequest(vault.request, vault.response)).rejects.toMatchObject({ status: 403 });

  expect(split.establish).not.toHaveBeenCalled();
});

it('accepts a vault-origin proof from an active combined credential for auth and app', async () => {
  const combined = vi.fn().mockResolvedValue([{ id: 'synthetic-key' }]);
  const split = fixture(true, combined);
  const vault = exchange(origin);
  const signedIn = { ...user, method: 'passkey' as const, methodId: 'synthetic-key' };

  vault.request.get = ((header: string) =>
    ({ origin, host: new URL(origin).host })[header as 'origin']) as Request['get'];
  vault.request.user = signedIn;
  vault.request.body = { challenge, target: mainOrigin };

  await split.handoff.issueRequest(vault.request, vault.response);

  expect(vault.json).toHaveBeenCalledWith({ handoffCode: expect.any(String) });

  vault.request.user = { ...signedIn, authenticatedAt: Date.now() - 61_000 };

  await expect(split.handoff.issueRequest(vault.request, vault.response)).rejects.toMatchObject({ status: 403 });

  vault.request.user = signedIn;
  combined.mockResolvedValueOnce([]);

  await expect(split.handoff.issueRequest(vault.request, vault.response)).rejects.toMatchObject({ status: 403 });

  vault.request.user = { ...signedIn, methodId: undefined };

  await expect(split.handoff.issueRequest(vault.request, vault.response)).rejects.toMatchObject({ status: 401 });

  vault.request.user = signedIn;
  vault.request.body = { challenge, target: appOrigin };

  await split.handoff.issueRequest(vault.request, vault.response);

  const auth = exchange(mainOrigin);

  auth.request.body = { code: 'b'.repeat(43), verifier };
  vi.spyOn(identity, 'readPrincipal').mockResolvedValue(signedIn);
  split.query.mockResolvedValueOnce({ rows: [{ principal: signedIn, sid: 'synthetic-source-session' }] });

  await split.handoff.exchangeRequest(auth.request, auth.response);

  expect(auth.cookie).toHaveBeenCalledWith(
    '__Host-visomi.auth',
    expect.stringMatching(/^s:synthetic-source-session\.[^=]+$/),
    expect.objectContaining({ httpOnly: true, secure: true }),
  );
});

it('binds a step-up to the initiating account and destination even without a destination session', async () => {
  const { handoff, query } = fixture(true, vi.fn().mockResolvedValue([{ id: 'synthetic-key' }]));
  const app = exchange(appOrigin);
  const account = { ...user, id: '33333333-3333-4333-8333-333333333333' };

  app.request.user = account;
  app.request.body = { target: 'app' };

  await handoff.startStepUp(app.request, app.response);

  const { intent } = app.json.mock.lastCall![0];
  const proof = createHash('sha256')
    .update(JSON.stringify([verifier, intent]))
    .digest('base64url');
  const code = await handoff.issue('synthetic-source-session', proof, appOrigin);
  const key = query.mock.lastCall![1][0];
  const source = {
    rows: [
      {
        principal: account,
        sid: 'synthetic-source-session',
        intent: createHash('sha256').update(intent).digest('base64url'),
      },
    ],
  };

  expect(handoff.readStepUp(intent)).toMatchObject({
    subjectId: account.id,
    version: account.version,
    target: appOrigin,
  });
  expect(() => handoff.requireStepUp(intent, account)).not.toThrow();
  expect(() => handoff.requireStepUp(intent, { ...account, version: account.version + 1 })).toThrow(
    'identity_mismatch',
  );
  expect(() => handoff.requireStepUp(intent, account, origin)).toThrow('identity_mismatch');

  app.request.user = undefined;
  app.request.body = { code, verifier, intent };
  query.mockResolvedValueOnce({ rows: [{ ...source.rows[0], intent: null }] });

  await expect(handoff.exchangeRequest(app.request, app.response)).rejects.toMatchObject({
    code: 'authentication_required',
  });

  query.mockResolvedValue(source);
  const read = vi.spyOn(identity, 'readPrincipal').mockResolvedValueOnce({ ...account, id: user.id });

  await expect(handoff.exchangeRequest(app.request, app.response)).rejects.toMatchObject({ code: 'identity_mismatch' });

  expect(app.cookie).not.toHaveBeenCalled();
  expect(query.mock.lastCall![1]).toEqual([key]);

  read.mockResolvedValueOnce(account);

  await handoff.exchangeRequest(app.request, app.response);

  expect(app.cookie).toHaveBeenCalledOnce();

  expect(() => handoff.readStepUp('invalid')).toThrow('challenge_invalid');
  expect(() => handoff.readStepUp(`${intent}.extra`)).toThrow('challenge_invalid');
  expect(() => handoff.readStepUp(`${Buffer.from('{}').toString('base64url')}.${intent.split('.')[1]}`)).toThrow(
    'challenge_invalid',
  );

  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 181_000);
  expect(() => handoff.readStepUp(intent)).toThrow('challenge_invalid');
});

it('starts step-up only for a full session on its originating or destination surface', async () => {
  const keys = vi.fn().mockResolvedValue([]);
  const { handoff } = fixture(true, keys);
  const app = exchange(appOrigin);
  const auth = exchange(mainOrigin);
  const vault = exchange(origin);
  const foreign = exchange('https://foreign.example.test');
  const withoutOrigin = exchange('');
  const withoutApp = fixture(true, keys, false).handoff;

  for (const { request } of [app, auth, vault, foreign, withoutOrigin]) {
    request.user = user;
    request.body = { target: 'vault' };
  }

  await expect(handoff.startStepUp(app.request, app.response)).rejects.toMatchObject({ status: 403 });

  await expect(handoff.startStepUp(foreign.request, foreign.response)).rejects.toMatchObject({ status: 403 });

  await expect(handoff.startStepUp(withoutOrigin.request, withoutOrigin.response)).rejects.toMatchObject({
    status: 403,
  });

  vault.request.user = { ...user, level: 'unverified' };

  await expect(handoff.startStepUp(vault.request, vault.response)).rejects.toMatchObject({ status: 403 });

  auth.request.body = { target: 'app' };

  await expect(withoutApp.startStepUp(auth.request, auth.response)).rejects.toMatchObject({ status: 403 });

  auth.request.body = { target: 'vault' };

  await handoff.startStepUp(auth.request, auth.response);

  expect(auth.json).toHaveBeenCalledWith({});

  keys.mockResolvedValueOnce([{ id: 'synthetic-key' }]);

  await handoff.startStepUp(auth.request, auth.response);

  const { intent } = auth.json.mock.lastCall![0];

  expect(() => handoff.readStepUp(intent)).toThrow('challenge_invalid');

  auth.request.body = { target: 'foreign' };

  await expect(handoff.startStepUp(auth.request, auth.response)).rejects.toMatchObject({ status: 400 });
});
