import type { Request } from 'express';
import { Cookie, MemoryStore, type SessionData } from 'express-session';
import { expect, it, vi } from 'vitest';

import { config, current, session, storage } from '../../../tests/support/auth-state';
import { authService } from '../../../tests/support/injection';
import { Recovery } from '../recovery/service';
import type { Principal } from '../shared/identity';

import { SessionResponses } from './response';

it('uses a fresh Passport session when establishing a different account', async () => {
  const { db } = storage();
  const transaction = vi.spyOn(db, 'transaction');
  const responses = authService(SessionResponses, db, config);
  const next = { ...current, id: '44444444-4444-4444-8444-444444444444' };
  const sessionStore = new MemoryStore();
  const save = vi.spyOn(sessionStore, 'set');
  const logIn = vi.fn((user: Principal, done: (error?: Error) => void) => {
    request.sessionID = 'new-passport-session';
    request.user = user;
    sessionStore.createSession(request, { cookie: new Cookie() });
    done();
  });
  const request = {
    sessionID: session.sid,
    session: { cookie: new Cookie(), csrf: 'old-csrf', totpEnrolled: 'old-account-factor' },
    sessionStore,
    user: current,
    logIn,
  } as unknown as Request;

  await responses.establish(request, next);

  expect(logIn).toHaveBeenCalledExactlyOnceWith(next, expect.any(Function));
  expect(request.sessionID).toBe('new-passport-session');
  expect(request.user).toBe(next);
  expect(request.session.csrf).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(request.session.totpEnrolled).toBeUndefined();
  expect(save).toHaveBeenCalledExactlyOnceWith(request.sessionID, request.session, expect.any(Function));
  expect(transaction).not.toHaveBeenCalled();
});

it('rotates a same-account recovery session with the shorter lifetime and binds its grant', async () => {
  const { db } = storage([[session]]);
  const bindGrant = vi.fn();
  const responses = authService(SessionResponses, db, config, [{ provide: Recovery, useValue: { bindGrant } }]);
  const next = { ...current, method: 'recovery', level: 'passkey-recovery', methodId: current.id } as const;
  const createSession = vi.fn<(_request: Request, data: SessionData) => void>();
  const logIn = vi.fn();
  const request = {
    sessionID: session.sid,
    session: { cookie: Object.assign(new Cookie(), { maxAge: config.sessionMaxAge }) },
    sessionStore: { createSession },
    user: current,
    logIn,
  } as unknown as Request;

  await responses.establish(request, next);

  expect(logIn).not.toHaveBeenCalled();
  expect(request.sessionID).not.toBe(session.sid);
  expect(createSession).toHaveBeenCalledOnce();
  expect(createSession.mock.calls[0][1].cookie.originalMaxAge).toBe(config.freshMaxAge);
  expect(bindGrant).toHaveBeenCalledExactlyOnceWith(session.sid, request.sessionID, next);
});
