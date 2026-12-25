import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  AuthHttpError,
  defineRoute,
  featureForOperation,
  HttpError,
  isHttpOperation,
  routes,
} from '@visomi-stack/web-backend-shared';

import type { AuthRuntime } from '../auth/runtime';
import { commonErrors, cookieSecurity } from '../auth/shared/contracts';
import { isBrowserAdmin } from '../auth/shared/identity';

import { createObservabilityQuery } from './jaeger';

import {
  telemetryFailureCategories,
  telemetryFeatures,
  telemetryKinds,
  telemetryWindows,
  traceIdPattern,
} from '@visomi-stack/web-shared-observability';

export const observabilityPath = '/admin/observability';
const featureSchema = z.enum(telemetryFeatures);
const at = z.number().int().describe('Unix microseconds');
const rangeTime = z.number().int().describe('Unix milliseconds');
const metrics = z.object({
  count: z.number().int(),
  failed: z.number().int(),
  cancelled: z.number().int(),
  notFound: z.number().int(),
  failureRate: z.number(),
  p50: z.number().nullable(),
  p95: z.number().nullable(),
});
const section = z.object({
  groups: z.array(
    metrics.extend({
      key: z.string(),
      kind: z.enum(telemetryKinds),
      name: z.string(),
      feature: featureSchema,
    }),
  ),
  failures: z.array(
    z.object({
      key: z.string(),
      feature: featureSchema,
      name: z.string(),
      category: z.enum(telemetryFailureCategories),
      count: z.number().int(),
      at,
      traceId: z.string().regex(traceIdPattern),
    }),
  ),
});
const snapshotContract = defineRoute({
  method: 'get',
  path: '/',
  operationId: 'observability_snapshot',
  summary: 'Read bounded backend and browser telemetry from Jaeger',
  description:
    'Requires a full verified session with the admin role. An operation filter infers its feature unless a matching feature is supplied.',
  tags: ['observability'],
  security: cookieSecurity,
  request: z.object({
    query: z.strictObject({
      window: z.enum(telemetryWindows).default('24h'),
      feature: featureSchema.describe('Defaults to the feature of the selected operation, if provided.').optional(),
      operation: z
        .string()
        .max(128)
        .refine(isHttpOperation)
        .describe('A reviewed backend operation. If feature is also supplied, it must match the operation.')
        .optional(),
    }),
  }),
  responses: {
    400: commonErrors[400],
    403: commonErrors[403],
    200: {
      description: 'Bounded aggregates and recent failures, or disabled if the private query URL is unset.',
      content: {
        'application/json': {
          schema: z.discriminatedUnion('state', [
            z.object({ state: z.literal('disabled') }),
            z.object({
              state: z.literal('ready'),
              limited: z.boolean(),
              coveredRange: z
                .object({ start: rangeTime, end: rangeTime })
                .nullable()
                .optional()
                .describe('Common covered interval after a search reaches its limit. Null if no interval is covered.'),
              backend: section.extend({
                operations: z.array(z.string()),
                series: z.array(
                  z.object({
                    feature: featureSchema,
                    buckets: z.array(
                      z.object({
                        at,
                        metrics: metrics
                          .nullable()
                          .describe('Null when the bucket starts before complete search coverage.'),
                      }),
                    ),
                  }),
                ),
              }),
              usage: section,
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
      handler: async (_request, response, { query: selection }) => {
        const operationFeature = featureForOperation(selection.operation);

        if (selection.operation && selection.feature && selection.feature !== operationFeature) {
          throw new HttpError(400, 'request_invalid');
        }

        const result = await query({ ...selection, feature: selection.feature ?? operationFeature });

        response.status(result.state === 'query_error' ? 502 : 200).json(result);
      },
    },
    { contract: exampleContract, handler: (_request, response) => response.status(204).end() },
  ]);

  return router;
}
