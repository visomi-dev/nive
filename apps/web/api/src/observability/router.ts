import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { AuthHttpError, defineRoute, routes } from '@visomi-stack/web-backend-shared';

import type { AuthRuntime } from '../auth/runtime';
import { commonErrors, cookieSecurity } from '../auth/shared/contracts';
import { isBrowserAdmin } from '../auth/shared/identity';

import { createObservabilityQuery } from './jaeger';

import { telemetryKinds } from '@visomi-stack/web-shared-observability';

export const observabilityPath = '/admin/observability';
const snapshotContract = defineRoute({
  method: 'get',
  path: '/',
  operationId: 'observability_snapshot',
  summary: 'Read the latest 24 hours of stored operational telemetry',
  description: 'Requires a full verified session with the admin role.',
  tags: ['observability'],
  security: cookieSecurity,
  request: z.object({}),
  responses: {
    403: commonErrors[403],
    200: {
      description: 'Bounded aggregate and recent failures, or disabled if the private query URL is unset.',
      content: {
        'application/json': {
          schema: z.discriminatedUnion('state', [
            z.object({ state: z.literal('disabled') }),
            z.object({
              state: z.literal('ready'),
              limited: z.boolean(),
              groups: z.array(
                z.object({
                  key: z.string(),
                  kind: z.enum(telemetryKinds),
                  name: z.string(),
                  count: z.number().int(),
                  failed: z.number().int(),
                  cancelled: z.number().int(),
                  failureRate: z.number(),
                  p50: z.number().nullable(),
                  p95: z.number().nullable(),
                }),
              ),
              failures: z.array(
                z.object({
                  key: z.string(),
                  outcome: z.enum(['rejected', 'error']),
                  at: z.number().int().describe('Unix microseconds'),
                }),
              ),
            }),
          ]),
        },
      },
    },
    502: {
      description: 'Private trace query is unavailable.',
      content: { 'application/json': { schema: z.object({ state: z.literal('query_error') }) } },
    },
  },
});
const exampleContract = defineRoute({
  method: 'get',
  path: '/example',
  operationId: 'observability_example',
  summary: 'Run a synthetic operation with no inputs or writes',
  description: 'Requires a full verified session with the admin role.',
  tags: ['observability'],
  security: cookieSecurity,
  request: z.object({}),
  responses: {
    204: { description: 'Synthetic operation completed.' },
    403: commonErrors[403],
  },
});

export const observabilityContracts = [snapshotContract, exampleContract].map((contract) => ({
  ...contract,
  path: contract.path === '/' ? observabilityPath : observabilityPath + contract.path,
}));

export const privateObservability: RequestHandler = (_request, response, next) => {
  response.set('Cache-Control', 'private, no-store').vary('Cookie');
  next();
};

export function createObservabilityRouter(auth: AuthRuntime, environment: NodeJS.ProcessEnv) {
  const router = Router();
  const query = createObservabilityQuery(environment);

  router.use(auth.requireInitialized, (request, _response, next) => {
    next(isBrowserAdmin(request.user) ? undefined : new AuthHttpError(403, 'permission_denied'));
  });

  routes.register(router, [
    {
      contract: snapshotContract,
      handler: async (_request, response) => {
        const result = await query();

        response.status(result.state === 'query_error' ? 502 : 200).json(result);
      },
    },
    { contract: exampleContract, handler: (_request, response) => response.status(204).end() },
  ]);

  return router;
}
