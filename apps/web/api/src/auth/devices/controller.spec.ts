import { createInjector, REALTIME_PUBLISHER } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';
import { expect, it, vi } from 'vitest';

import { AUTH_CONFIG } from '../shared/config';
import { SessionResponses } from '../sessions/response';

import { DevicesController } from './controller';
import { Devices } from './service';

it('notifies only after the local agent session is saved and keeps delivery failures out of the response', async () => {
  const user = { method: 'local-agent', id: 'synthetic-user' };
  const send = vi.fn().mockResolvedValue(undefined);
  const notifyUser = vi.fn().mockRejectedValue(new Error('synthetic_transport_failure'));
  const consume = vi.fn().mockResolvedValue(user);
  const controller = createInjector([
    DevicesController,
    { provide: AUTH_CONFIG, useValue: {} },
    { provide: Devices, useValue: { consume } },
    { provide: SessionResponses, useValue: { send } },
    { provide: REALTIME_PUBLISHER, useValue: { notifyUser } },
  ]).get<DevicesController>(DevicesController);
  const request = { sessionID: 'synthetic-session' } as Request;
  const response = {} as Response;

  await controller.consumeApproval(request, response, { body: { requestId: 'synthetic-request', userCode: '000001' } });

  expect(send).toHaveBeenCalledExactlyOnceWith(request, response, user);
  expect(notifyUser).toHaveBeenCalledExactlyOnceWith(user.id);
  expect(send.mock.invocationCallOrder[0]).toBeLessThan(notifyUser.mock.invocationCallOrder[0]);
});

const approvalRequest = (origin: string) =>
  ({ get: () => origin, sessionID: 'synthetic-session' }) as unknown as Request;

it('reserves browser approvals for the application and local agent approvals for the runtime host', async () => {
  const origin = 'https://app.example.test';
  const runtimeOrigin = 'https://vault.example.test';
  const requestApproval = vi.fn().mockResolvedValue({});
  const controller = createInjector([
    DevicesController,
    { provide: AUTH_CONFIG, useValue: { origin, runtimeOrigin } },
    { provide: Devices, useValue: { request: requestApproval } },
    { provide: SessionResponses, useValue: {} },
  ]).get<DevicesController>(DevicesController);
  const json = vi.fn();
  const response = { status: vi.fn().mockReturnValue({ json }) } as unknown as Response;
  const email = 'synthetic@example.test';

  await expect(
    controller.requestApproval(approvalRequest(runtimeOrigin), response, { body: { email } }),
  ).rejects.toMatchObject({
    status: 403,
  });

  await expect(
    controller.requestApproval(approvalRequest(origin), response, { body: { email, kind: 'local-agent' } }),
  ).rejects.toMatchObject({ status: 403 });

  await controller.requestApproval(approvalRequest(runtimeOrigin), response, { body: { email, kind: 'local-agent' } });

  await controller.requestApproval(approvalRequest(origin), response, { body: { email } });

  expect(requestApproval.mock.calls).toEqual([
    ['synthetic-session', email, 'local-agent'],
    ['synthetic-session', email, 'browser'],
  ]);
});
