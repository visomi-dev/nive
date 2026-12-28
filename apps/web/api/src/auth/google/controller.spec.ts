import type { Request, Response } from 'express';
import { expect, it, vi } from 'vitest';

import { config, flow, session, storage } from '../../../tests/support/auth-state';
import { authService } from '../../../tests/support/injection';

import { GoogleAccountConfirmation } from './account';
import { GoogleController } from './controller';
import { Google } from './service';

it('keeps the pending confirmation in the owning session and only clears the cancelled flow', async () => {
  const pending = { flowId: flow.id, factor: 'account', expiresAt: flow.expiresAt, methods: { passkey: true } };
  const cancel = vi.fn();
  const controller = authService(GoogleController, storage().db, config, [
    { provide: Google, useValue: { emailComplete: vi.fn().mockResolvedValue({ pending }) } },
    { provide: GoogleAccountConfirmation, useValue: { cancel } },
  ]);
  const save = vi.fn((done: () => void) => done());
  const request = {
    get: (name: string) => (name === 'origin' ? config.origin : new URL(config.origin).host),
    sessionID: session.sid,
    session: { save },
  } as unknown as Request;
  const json = vi.fn();
  const response = { status: vi.fn().mockReturnValue({ json }), json } as unknown as Response;
  const wrongOrigin = { ...request, get: () => 'https://other.example.test' } as unknown as Request;

  expect(() => controller.pendingGoogle(wrongOrigin, response)).toThrow('permission_denied');

  await controller.verifyGoogleEmail(request, response, { body: { flowId: flow.id, code: '123456' } });

  expect(save).toHaveBeenCalledOnce();
  expect(request.session.googlePending).toMatchObject({ entry: 'sign-in', flowId: flow.id });

  const otherFlowId = '33333333-3333-4333-8333-333333333333';

  await controller.cancel(request, response, { body: { flowId: otherFlowId } });

  expect(cancel).toHaveBeenCalledExactlyOnceWith(session.sid, otherFlowId);
  expect(request.session.googlePending).toMatchObject({ flowId: flow.id });
  expect(save).toHaveBeenCalledOnce();
});
