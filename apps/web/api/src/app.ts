import type { PushSender, WebPushConfig } from '@nive/backend-notifications';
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
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { assistantJobsEnabled } from '@nive/backend-assistant';
import { documentStorageEnabled } from '@nive/backend-assistant/documents';
import type { BackupObjects } from '@visomi-stack/backend-db';
import { createPrivateObjects, type PrivateObjects } from '@visomi-stack/backend-shared';
import { isSyncActivityRequest, vaultProductHeader, vaultProductProtocol } from '@visomi-stack/shared-db';

import {
  combinedPasskeyContracts,
  firstPasskeyContracts,
  passkeysContracts,
  replacementContracts,
  vaultPasskeyContracts,
} from './auth/passkeys/contract';
import { passkeyRecoveryContracts } from './auth/passkeys/recovery-contract';
import { authErrorHandler, createAuthRouter, localAgentRouter } from './auth/router';
import type { AuthRuntime } from './auth/runtime';
import {
  apiOperationContracts,
  createOpenApiDocument,
  documentationContract,
  homeContract,
  passkeyRecoveryApiContracts,
} from './openapi';
import { createVaultRouter, vaultApiContracts, vaultPath } from './db/router';
import { vaultHistoryCleanupEnabled } from './db/vault-history-switch';
import { vaultSpaceWarningEnabled } from './db/vault-space-switch';
import { documentApiContracts, documentsPath } from './documents/contract';
import { createDocumentRouter } from './documents/router';
import { createObservabilityRouter, observabilityPath, privateObservability } from './observability/router';
import { householdAccountsEnabled } from './household/accounts-switch';
import { householdBlocksEnabled } from './household/blocks-switch';
import { createRuntimeIntake } from './observability/runtime-intake';
import { pushContracts } from './notifications/contract';
import { paymentContracts } from './notifications/payment-contract';
import { createPushRouter } from './notifications/router';
import { PushNotifications } from './notifications/service';
import { assistantApiContracts, assistantJobsPath, createAssistantRepliesRouter } from './assistant/replies';

export { createAuthentication } from './auth/runtime';
export { anonymous } from './auth/shared/authorization';
export type { AuthorizationContext, AuthorizationPolicy, AuthorizationRequirement } from './auth/shared/authorization';
export { authConfig } from './auth/shared/config';
export { webPushConfig } from '@nive/backend-notifications';
export { PushNotifications } from './notifications/service';
export { createBackupObjects } from './db/s3-backup';
export { startVaultHistoryCleanup } from './db/vault-history-cleanup';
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
  documentObjects?: PrivateObjects;
  webPush?: WebPushConfig;
  pushSender?: PushSender;
  paymentReminders?: boolean;
};

type ApiFeatures = {
  household: { blocks: boolean; accounts: boolean };
  documentStorage: boolean;
  assistantJobs: boolean;
  vaultSpaceWarning: boolean;
  vaultHistoryCleanup: boolean;
};

export function createApp(options: AppOptions = {}) {
  const app = express();
  const features: ApiFeatures = {
    household: { blocks: householdBlocksEnabled(), accounts: householdAccountsEnabled() },
    documentStorage: documentStorageEnabled(process.env),
    assistantJobs: assistantJobsEnabled(process.env),
    vaultSpaceWarning: vaultSpaceWarningEnabled(),
    vaultHistoryCleanup: vaultHistoryCleanupEnabled(),
  };
  const vaultContracts = apiContracts(options, features);
  const document = createOpenApiDocument(options.basePath, vaultContracts);
  const observability = options.observability ?? currentObservability();

  app.disable('x-powered-by');

  app.use(vaultPath, (_request, response, next) => {
    response.set(vaultProductHeader, vaultProductProtocol);
    next();
  });

  if (options.trustProxy) {
    app.set('trust proxy', options.trustProxy);
  }

  if (observability) {
    app.use(
      httpObservability(observability, isSyncActivityRequest),
      operationRoutes(apiOperationContracts(vaultContracts)),
    );
  }

  if ((options.helmetMode ?? 'managed') === 'managed') {
    app.use(securityHeaders());
  }

  app.use(passkeyRoutes());

  const disabledPaths = [
    ...(features.documentStorage ? [] : [documentsPath]),
    ...(features.assistantJobs ? [] : [assistantJobsPath]),
  ];

  if (disabledPaths.length) {
    app.use(disabledPaths, (_request, response) =>
      response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' }),
    );
  }

  registerSurface(app, options, features, observability);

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

function passkeyRoutes() {
  const router = Router();
  const auth = [
    ...Object.values(combinedPasskeyContracts),
    ...Object.values(firstPasskeyContracts),
    ...Object.values(passkeysContracts),
    ...Object.values(replacementContracts),
    ...Object.values(passkeyRecoveryContracts),
  ];
  const unlockPath = '/vault/unlock-passkeys';
  const supported = [
    ...auth.map(({ path }) => `/auth${path}`),
    ...Object.values(vaultPasskeyContracts).map(({ path }) => `${unlockPath}${path === '/' ? '' : path}`),
  ];

  // Give unknown passkey paths a 404 before session and CSRF guards run.
  router.all([...supported, '/auth/passkeys/combined/step-up/start'], (_request, _response, next) => next('router'));

  router.use(['/auth/passkeys', unlockPath], (_request, response) => {
    response.status(404).set('cache-control', 'no-store').json({ error: 'not_found' });
  });

  return router;
}

function registerSurface(
  app: ReturnType<typeof express>,
  options: AppOptions,
  { household, documentStorage, assistantJobs, vaultSpaceWarning, vaultHistoryCleanup }: ApiFeatures,
  observability?: Observability,
): void {
  app.use(createRuntimeIntake(observability));
  app.use(observabilityPath, privateObservability);

  if (options.auth) {
    if ((options.authMode ?? 'managed') === 'managed') {
      app.use(options.auth.middleware);
    }

    app.use(restrictPasskeyRecovery);
    app.use('/auth', createAuthRouter(options.auth), authErrorHandler);

    app.use(observabilityPath, createObservabilityRouter(options.auth, process.env));
    app.use('/vault/agent', localAgentRouter(options.auth), authErrorHandler);
    const push = new PushNotifications(options.auth.database, options.webPush, options.pushSender);

    const paymentsEnabled = Boolean(options.paymentReminders && options.webPush);

    app.use(createPushRouter(options.auth, push, paymentsEnabled));

    if (documentStorage) {
      app.use(
        documentsPath,
        createDocumentRouter(options.auth, options.documentObjects ?? createPrivateObjects(process.env)),
      );
    }

    if (assistantJobs) {
      app.use(assistantJobsPath, createAssistantRepliesRouter(options.auth));
    }

    app.use(
      vaultPath,
      createVaultRouter(
        options.auth,
        { household, paymentsEnabled, vaultSpaceWarning, vaultHistoryCleanup },
        options.backupObjects,
      ),
    );
  } else {
    app.use('/auth', (_request, _response, next) => next(new HttpError(503, 'authentication_unavailable')));
  }
}

const recoveryContinuationPaths = new Set(
  [
    passkeyRecoveryContracts.resume,
    replacementContracts.checklist,
    replacementContracts.options,
    replacementContracts.verify,
    replacementContracts.commit,
    replacementContracts.cancel,
  ].map(({ path }) => `/auth${path}`),
);

function restrictPasskeyRecovery(request: Request, _response: Response, next: NextFunction): void {
  // Keep the allowlist in force even when Passport can no longer restore an expired grant.
  const stored = request.session?.passport?.user;
  const allowed = request.method === 'POST' && recoveryContinuationPaths.has(request.path);

  next(stored?.level === 'passkey-recovery' && !allowed ? new HttpError(403, 'permission_denied') : undefined);
}

// Match static API templates before authentication and request validation can reject them.
function operationRoutes(contracts: readonly RouteContract[]) {
  const router = Router();

  router.use((_request, response, next) => {
    setHttpOperation(response, 'api.unmatched');
    next();
  });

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

function apiContracts({ auth }: AppOptions, { documentStorage, assistantJobs }: ApiFeatures) {
  if (!auth) {
    return [];
  }

  return [
    ...vaultApiContracts,
    ...passkeyRecoveryApiContracts,
    ...Object.values(pushContracts),
    ...Object.values(paymentContracts),
    ...(documentStorage ? documentApiContracts : []),
    ...(assistantJobs ? assistantApiContracts : []),
  ];
}
