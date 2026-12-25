import type { Server, ServerResponse } from 'node:http';

import type { Request, RequestHandler, Response } from 'express';

import { failedAfterHeaders } from '../../http/http-error-handler';
import type { HttpOperation } from '../lib/http-operations';
import type { Observability } from '../lib/observability';

export { httpErrorHandler as operationalErrorHandler } from '../../http/http-error-handler';

const ownershipKey = Symbol.for('visomi-stack.http-observability.v1');

type Ownership = ReturnType<Observability['beginHttp']>;
const operationKey = Symbol.for('visomi-stack.http-operation.v1');

const shutdownKey = Symbol.for('visomi-stack.http-shutdown.v1');

type ShutdownState = { forced: boolean };
type InstrumentedResponse = Response & {
  [ownershipKey]?: Ownership;
  [operationKey]?: string;
  [shutdownKey]?: ShutdownState;
};

export function httpConnectionDrainer(server: Server): () => void {
  const shutdown: ShutdownState = { forced: false };

  server.prependListener('request', (_request, response: ServerResponse & { [shutdownKey]?: ShutdownState }) => {
    response[shutdownKey] = shutdown;
  });

  return () => {
    shutdown.forced = true;
    server.closeAllConnections();
  };
}

export function setHttpOperation(response: InstrumentedResponse, operation: string): void {
  response[operationKey] = operation;
}

export function markHttpOperation(operation: HttpOperation): RequestHandler {
  return (_request, response, next) => {
    setHttpOperation(response, operation);
    next();
  };
}

export function httpObservability(observability: Observability, skip?: (request: Request) => boolean): RequestHandler {
  return (incoming, response: InstrumentedResponse, next) => {
    if (skip?.(incoming)) {
      next();

      return;
    }

    const existing = response[ownershipKey];

    if (existing) {
      existing.run(next);

      return;
    }

    const request = observability.beginHttp();

    response[ownershipKey] = request;
    request.run(() => {
      const ids = observability.correlation();

      if (ids) {
        response.setHeader('x-request-id', ids.requestId);
      }

      const complete = () => {
        response.off('finish', complete);
        response.off('close', complete);
        const status = response.statusCode;
        const interrupted = !response.writableFinished;
        let outcome: Parameters<Ownership['finish']>[0] = 'success';

        if (status >= 500 || failedAfterHeaders(response) || (interrupted && response[shutdownKey]?.forced)) {
          outcome = 'server_error';
        } else if (interrupted) {
          outcome = 'aborted';
        } else if (status >= 400) {
          outcome = 'client_error';
        }

        request.finish(outcome, status, response[operationKey]);
      };

      response.once('finish', complete);
      response.once('close', complete);
      next();
    });
  };
}
