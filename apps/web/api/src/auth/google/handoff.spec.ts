import { createHash } from 'node:crypto';

import { DATABASE_POOL, type Database } from '@visomi-stack/backend-db';
import { afterEach, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';

import { authInjector } from '../../../tests/support/injection';
import { SessionResponses } from '../sessions/response';
import { authConfig } from '../shared/config';
import * as identity from '../shared/identity';

import { GoogleController } from './controller';
import { GoogleHandoff } from './handoff';
import { Google } from './service';

const origin = 'https://vault.nive.example.test';
const mainOrigin = 'https://nive.example.test';
const user = { id: 'synthetic-principal', method: 'google' } as identity.Principal;
const verifier = 'synthetic-verifier';
const challenge = createHash('sha256').update(verifier).digest('base64url');

function fixture(split: boolean) {
  const config = authConfig({
    origin,
    rpId: 'nive.example.test',
    mainOrigin: split ? mainOrigin : undefined,
    secret: 'synthetic-session-secret-with-32-bytes',
  });
  const query = vi.fn();
  const send = vi.fn();
  const start = vi.fn();
  const complete = vi.fn().mockResolvedValue({ user });
  const emailComplete = vi.fn().mockResolvedValue(user);
  const injector = authInjector({} as Database, config, [
    { provide: DATABASE_POOL, useValue: { query } },
    { provide: SessionResponses, useValue: { send } },
    { provide: Google, useValue: { start, complete, emailComplete } },
  ]);

  return {
    controller: injector.get<GoogleController>(GoogleController),
    handoff: injector.get<GoogleHandoff>(GoogleHandoff),
    query,
    send,
    start,
    complete,
  };
}

function exchange(from: string) {
  const request = {
    sessionID: 'synthetic-source-session',
    get: (header: string) => ({ origin: from, 'x-auth-locale': 'en' })[header as 'origin'],
  } as Request;
  const json = vi.fn();
  const response = { json, status: vi.fn().mockReturnValue({ json }) } as unknown as Response;

  return { request, response, json };
}

afterEach(() => vi.restoreAllMocks());

it('stores only the digest and consumes against the source session and target-origin verifier', async () => {
  const { handoff, query } = fixture(true);
  const read = vi.spyOn(identity, 'readPrincipal').mockResolvedValueOnce(user).mockResolvedValueOnce(false);
  const code = await handoff.issue('synthetic-source-session', user, challenge);
  const key = query.mock.calls[0][1][0];

  expect(key).not.toContain(code);
  expect(query.mock.calls[0][0]).toContain("interval '60 seconds'");
  expect(query.mock.calls[0][1][1]).toContain('synthetic-source-session');
  query.mockResolvedValueOnce({ rows: [{ principal: user }] }).mockResolvedValueOnce({ rows: [] });

  await expect(handoff.consume(code, verifier)).resolves.toEqual(user);

  expect(query.mock.calls[1][0]).toContain('DELETE FROM auth_sessions');
  expect(query.mock.calls[1][1]).toEqual([key]);
  expect(read).toHaveBeenCalledWith({}, user);

  await expect(handoff.consume(code, verifier)).rejects.toMatchObject({ status: 401 });
});

it('starts Google only on the public origin and issues a handoff after token or email verification', async () => {
  const { controller, query, complete, start, send } = fixture(true);
  const main = exchange(mainOrigin);
  const vault = exchange(origin);
  const body = { flowId: 'synthetic-flow', idToken: 'synthetic-token', handoffChallenge: challenge };

  await controller.startGoogle(main.request, main.response, { body: { intent: 'login' } });

  expect(start).toHaveBeenCalledOnce();

  await expect(
    controller.startGoogle(main.request, main.response, { body: { intent: 'reauth' } }),
  ).rejects.toMatchObject({ status: 403 });

  await expect(
    controller.startGoogle(vault.request, vault.response, { body: { intent: 'login' } }),
  ).rejects.toMatchObject({ status: 403 });

  await expect(controller.completeGoogle(vault.request, vault.response, { body })).rejects.toMatchObject({
    status: 403,
  });

  await expect(
    controller.completeGoogle(main.request, main.response, { body: { ...body, handoffChallenge: undefined } }),
  ).rejects.toMatchObject({ status: 403 });

  const pending = { flowId: 'synthetic-email-flow', factor: 'email' };

  complete.mockResolvedValueOnce({ pending });

  await controller.completeGoogle(main.request, main.response, { body });

  expect(main.json).toHaveBeenLastCalledWith(pending);

  await controller.completeGoogle(main.request, main.response, { body });

  await controller.verifyGoogleEmail(main.request, main.response, {
    body: { flowId: pending.flowId, code: '123456', handoffChallenge: challenge },
  });

  expect(main.json).toHaveBeenLastCalledWith({ handoffCode: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  expect(query).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it('exchanges only on the vault and preserves single-origin authentication for the standalone API', async () => {
  const split = fixture(true);
  const standalone = fixture(false);
  const main = exchange(mainOrigin);
  const vault = exchange(origin);
  const body = { code: 'synthetic-handoff', verifier };

  vi.spyOn(identity, 'readPrincipal').mockResolvedValue(user);
  split.query.mockResolvedValue({ rows: [{ principal: user }] });

  await expect(split.controller.exchangeHandoff(main.request, main.response, { body })).rejects.toMatchObject({
    status: 403,
  });

  await expect(standalone.controller.exchangeHandoff(vault.request, vault.response, { body })).rejects.toMatchObject({
    status: 403,
  });

  await split.controller.exchangeHandoff(vault.request, vault.response, { body });

  expect(split.send).toHaveBeenCalledWith(vault.request, vault.response, user);

  await standalone.controller.completeGoogle(vault.request, vault.response, {
    body: {
      flowId: 'synthetic-flow',
      idToken: 'synthetic-token',
    },
  });

  expect(standalone.send).toHaveBeenCalledWith(vault.request, vault.response, user);
});
