import { json, Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { defineRoute, routes, type Observability } from '@visomi-stack/web-backend-shared';

import { runtimeActivitySchema, runtimeTelemetryPath } from '@visomi-stack/web-shared-observability';

export const runtimeTelemetryContract = defineRoute({
  method: 'post',
  path: runtimeTelemetryPath,
  operationId: 'telemetry_runtime',
  summary: 'Accept an anonymous, allowlisted personal runtime activity',
  tags: ['observability'],
  security: [],
  request: z.object({ body: runtimeActivitySchema, query: z.strictObject({}) }),
  responses: {
    202: { description: 'Activity accepted.' },
    400: { description: 'Invalid activity.' },
    403: { description: 'Browser or credentialed request rejected.' },
    413: { description: 'Activity body too large.' },
    429: { description: 'Runtime telemetry budget exhausted.' },
  },
});

const parse = json({ limit: 256, inflate: false });
const runtimeJson: RequestHandler = (request, response, next) => {
  parse(request, response, (error) => {
    if (error) {
      response.status(error.type === 'entity.too.large' ? 413 : 400).json({ error: 'request_invalid' });

      return;
    }

    next();
  });
};

export function createRuntimeIntake(observability?: Observability): Router {
  const router = Router();
  let resetAt = 0;
  let accepted = 0;

  // A single bucket needs no caller identifiers and resets on demand.
  const limit: RequestHandler = (_request, response, next) => {
    const now = performance.now();

    if (now >= resetAt) {
      resetAt = now + 60_000;
      accepted = 0;
    }

    if (accepted >= 120) {
      response.status(429).json({ error: 'telemetry_limited' });

      return;
    }

    accepted++;
    next();
  };

  routes.register(router, [
    {
      contract: runtimeTelemetryContract,
      beforeValidation: [
        (request, response, next) => {
          response.set('Cache-Control', 'no-store');

          if (['origin', 'cookie', 'authorization'].some((header) => request.get(header) !== undefined)) {
            response.status(403).json({ error: 'permission_denied' });

            return;
          }

          next();
        },
        limit,
        runtimeJson,
      ],
      handler: (_request, response, { body }) => {
        observability?.runtimeActivity(body);
        response.status(202).end();
      },
    },
  ]);

  return router;
}
