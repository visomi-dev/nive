import { createInjector, REALTIME_PUBLISHER } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';
import { expect, it, vi } from 'vitest';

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
