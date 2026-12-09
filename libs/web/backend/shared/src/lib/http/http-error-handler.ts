import type { ErrorRequestHandler, Response } from 'express';

import { HttpError } from './http-error';

// The error handler and observability middleware can come from separate bundles.
const responseErrorKey = Symbol.for('visomi-stack.http-response-error.v1');

type ErrorTrackedResponse = Response & { [responseErrorKey]?: true };

export function failedAfterHeaders(response: ErrorTrackedResponse): boolean {
  return response[responseErrorKey] === true;
}

export const httpErrorHandler: ErrorRequestHandler = (error, _request, response: ErrorTrackedResponse, _next) => {
  if (response.headersSent) {
    response[responseErrorKey] = true;
    response.destroy();

    return;
  }

  if (HttpError.is(error)) {
    // These fields are explicitly public. None are passed to operational telemetry.
    response.status(error.status).json({
      error: error.code,
      ...(error.publicMessage === undefined ? {} : { message: error.publicMessage }),
      ...(error.body === undefined ? {} : { body: error.body }),
    });

    return;
  }

  response.status(500).json({ error: 'internal_error' });
};
