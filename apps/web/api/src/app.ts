import {
  currentObservability,
  HttpError,
  httpErrorHandler,
  httpObservability,
  httpOperationFor,
  routes,
  securityHeaders,
  setHttpOperation,
  type Observability,
  type RouteContract,
} from '@visomi-stack/web-backend-shared';
import express, { Router } from 'express';
import type { BackupObjects } from '@visomi-stack/backend-db';

import { authErrorHandler, createAuthRouter } from './auth/router';
import type { AuthRuntime } from './auth/runtime';
import { authContracts, createOpenApiDocument, documentationContract, homeContract } from './openapi';
import { createVaultRouter, vaultApiContracts, vaultPath } from './db/router';
import {
  createObservabilityRouter,
  observabilityContracts,
  observabilityPath,
  privateObservability,
} from './observability/router';
import { createRuntimeIntake, runtimeTelemetryContract } from './observability/runtime-intake';

export { createAuthentication } from './auth/runtime';
export { anonymous } from './auth/shared/authorization';
export type { AuthorizationContext, AuthorizationPolicy, AuthorizationRequirement } from './auth/shared/authorization';
export { authConfig } from './auth/shared/config';
export { createBackupObjects } from './db/s3-backup';
export const vaultApiVersion = 1;

export type AppOptions = {
  observability?: Observability;
  auth?: AuthRuntime;
  authMode?: 'managed' | 'inherited';
  errorMode?: 'managed' | 'inherited';
  helmetMode?: 'managed' | 'inherited';
  trustProxy?: string[] | 1;
  basePath?: string;
  backupObjects?: BackupObjects;
};

export function createApp(options: AppOptions = {}) {
  const app = express();
  const vaultContracts = options.auth ? vaultApiContracts : [];
  const document = createOpenApiDocument(options.basePath, vaultContracts);
  const observability = options.observability ?? currentObservability();

  app.disable('x-powered-by');

  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  if (observability) {
    app.use(
      httpObservability(observability),
      operationRoutes([...authContracts, ...vaultContracts, ...observabilityContracts, runtimeTelemetryContract]),
    );
  }

  if ((options.helmetMode ?? 'managed') === 'managed') {
    app.use(securityHeaders());
  }

  app.use(createRuntimeIntake(observability));
  app.use(observabilityPath, privateObservability);

  if (options.auth) {
    if ((options.authMode ?? 'managed') === 'managed') {
      app.use(options.auth.middleware);
    }

    app.use('/auth', createAuthRouter(options.auth), authErrorHandler);
    app.use(observabilityPath, createObservabilityRouter(options.auth, process.env));
    app.use(vaultPath, createVaultRouter(options.auth, options.backupObjects));
  } else {
    app.use('/auth', (_request, _response, next) => next(new HttpError(503, 'authentication_unavailable')));
  }

  routes.register(app, [
    { contract: documentationContract, handler: (_request, response) => response.json(document) },
    { contract: homeContract, handler: (_request, response) => response.json({ message: 'Hello API' }) },
  ]);
  app.use((_request, response) => {
    response.status(404).json({ error: 'not_found' });
  });

  if ((options.errorMode ?? 'managed') === 'managed') {
    app.use(httpErrorHandler);
  }

  return app;
}

// Match static API templates before authentication and request validation can reject them.
function operationRoutes(contracts: readonly RouteContract[]) {
  const router = Router();

  for (const { method, path, operationId } of contracts) {
    const operation = httpOperationFor(operationId);

    if (!operation) {
      continue;
    }

    const expected = method.toUpperCase();

    router.all(path, (request, response, next) => {
      const isHeadRequest = expected === 'GET' && request.method === 'HEAD';

      if (request.method !== expected && !isHeadRequest) {
        next('route');

        return;
      }

      setHttpOperation(response, operation);
      next('router');
    });
  }

  return router;
}
