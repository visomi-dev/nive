import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';

import type { RealtimeRuntime } from '@visomi-stack/backend-shared';
import { currentObservability, type Observability } from '@visomi-stack/web-backend-shared';
import type { Request, RequestHandler, Response } from 'express';
import { Server } from 'socket.io';

import { attachDeviceApprovals, type DeviceApprovalAccess } from './devices/approval';
import { attachSessionChannel, type ReadSessionUser } from './session/channel';
import { attachVaultWatch, type VaultWatch } from './vault/watch';

export type RealtimeAccess = DeviceApprovalAccess & {
  origin: string;
  runtimeOrigin?: string;
  requireOriginHost?: boolean;
  readSession: RequestHandler;
  readUser: ReadSessionUser;
  watchVault?: VaultWatch;
};

export function attachRealtimeServer(server: HttpServer, access: RealtimeAccess) {
  const origins = [new URL(access.origin), ...(access.runtimeOrigin ? [new URL(access.runtimeOrigin)] : [])];
  const io = new Server(server, {
    path: '/socket.io',
    serveClient: false,
    transports: ['websocket'],
    allowRequest: (request, next) => {
      const allowed = origins.some(
        ({ origin, host }) =>
          request.headers.origin === origin && (!access.requireOriginHost || request.headers.host === host),
      );

      next(null, allowed);
    },
    maxHttpBufferSize: 4096,
    connectTimeout: 5000,
  });

  type Finish = ReturnType<Observability['beginRealtime']>['finish'];
  const pending = new WeakMap<IncomingMessage, Finish>();
  const finishHandshake = (request: IncomingMessage, outcome: Parameters<Finish>[0], status?: number) => {
    const operation = pending.get(request);

    pending.delete(request);
    operation?.(outcome, status);
  };

  io.engine.on('connection', (socket) => finishHandshake(socket.request, 'success'));
  io.engine.on('connection_error', ({ req, code }: { req: IncomingMessage; code: number }) =>
    finishHandshake(req, 'client_error', code === 4 ? 403 : 400),
  );

  io.engine.use((request: IncomingMessage, response: ServerResponse, next: (error?: unknown) => void) => {
    const operation = currentObservability()?.beginRealtime('realtime.handshake');

    if (operation) {
      const close = () => finishHandshake(request, 'aborted');

      request.socket.once('close', close);
      // The Engine.IO request lives for the connection, so remove the close listener
      // as soon as the upgrade succeeds or fails.
      pending.set(request, (outcome, status) => {
        request.socket.off('close', close);
        operation.finish(outcome, status);
      });
    }

    // Engine.IO handles the upgrade before Express, so apply signed-cookie session middleware here.
    access.readSession(request as Request, response as Response, (error) => {
      if (error) {
        finishHandshake(request, 'server_error');
      }

      next(error);
    });
  });
  const notifyDeviceApproval = attachDeviceApprovals(io, access);
  const session = attachSessionChannel(io, access.readUser);

  return {
    ...session,
    notifyDeviceApproval,
    notifyVault: access.watchVault && attachVaultWatch(io, access.watchVault),
    async close(): Promise<void> {
      await io.close();
    },
  } satisfies RealtimeRuntime;
}
