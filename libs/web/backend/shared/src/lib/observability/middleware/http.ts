import type { RequestHandler, Response } from 'express';

import type { Observability } from '../lib/observability';

export { httpErrorHandler as operationalErrorHandler } from '../../http/http-error-handler';

const ownershipKey = Symbol.for('visomi-stack.http-observability.v1');

type Ownership = ReturnType<Observability['beginHttp']>;
const operationKey = Symbol.for('visomi-stack.http-operation.v1');

type InstrumentedResponse = Response & { [ownershipKey]?: Ownership; [operationKey]?: string };

export function setHttpOperation(response: InstrumentedResponse, operation: string): void {
  response[operationKey] = operation;
}

export function httpObservability(observability: Observability): RequestHandler {
  return (_request, response: InstrumentedResponse, next) => {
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
        let outcome: Parameters<Ownership['finish']>[0] = 'success';

        if (!response.writableFinished) {
          outcome = 'aborted';
        } else if (status >= 500) {
          outcome = 'server_error';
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
