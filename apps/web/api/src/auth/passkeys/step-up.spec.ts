import type { Request, Response } from 'express';
import { afterEach, expect, it, vi } from 'vitest';

import { config, current, session, storage } from '../../../tests/support/auth-state';
import { authService } from '../../../tests/support/injection';

import { PasskeyStepUp } from './step-up';

function request(origin = config.origin) {
  return {
    get: (name: string) => (name === 'origin' ? origin : new URL(config.origin).host),
    sessionID: session.sid,
    user: current,
  } as Request;
}

afterEach(() => vi.restoreAllMocks());

it('issues a short-lived step-up intent only for the same-origin browser with an active credential', async () => {
  const { db } = storage([[{ id: 'synthetic-credential' }], []]);
  const stepUp = authService(PasskeyStepUp, db, config);
  const json = vi.fn<(body: { intent?: string }) => void>();
  const response = { json } as unknown as Response;

  await expect(stepUp.start(request('https://other.example.test'), response)).rejects.toMatchObject({
    code: 'permission_denied',
  });

  await stepUp.start(request(), response);

  const { intent } = json.mock.calls[0][0];

  expect(stepUp.read(session.sid, intent!)).toMatchObject({ subjectId: current.id, version: current.version });
  expect(() => stepUp.require(session.sid, intent!, current)).not.toThrow();
  expect(() => stepUp.require(session.sid, intent!, { ...current, version: current.version + 1 })).toThrow(
    'identity_mismatch',
  );
  expect(() => stepUp.require(session.sid, intent!, { ...current, id: 'different-account' })).toThrow(
    'identity_mismatch',
  );
  expect(() => stepUp.read('different-session', intent!)).toThrow('challenge_invalid');
  expect(() => stepUp.read(session.sid, `${intent}.extra`)).toThrow('challenge_invalid');
  expect(() => stepUp.read(session.sid, 'incomplete')).toThrow('challenge_invalid');

  const expired = Date.now() + config.challengeMaxAge + 1;

  vi.spyOn(Date, 'now').mockReturnValue(expired);
  expect(() => stepUp.read(session.sid, intent!)).toThrow('challenge_invalid');

  await stepUp.start(request(), response);

  expect(json).toHaveBeenLastCalledWith({});
});
