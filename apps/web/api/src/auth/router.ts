import { AuthHttpError, routes } from '@visomi-stack/web-backend-shared';
import type { NextFunction, Request, Response } from 'express';
import { Router, json } from 'express';

import { createAgentApprovalRouter, createDeviceRouter } from './devices/router';
import { createEmailRouter } from './email/router';
import { createGoogleRouter } from './google/router';
import { createMethodRouter } from './methods/router';
import { replacementContracts } from './passkeys/contract';
import { passkeyRecoveryContracts } from './passkeys/recovery-contract';
import { createPasskeyRouter } from './passkeys/router';
import { createPasswordRouter } from './password/router';
import { createRecoveryRouter } from './recovery/router';
import type { AuthRuntime } from './runtime';
import { createSessionRouter } from './sessions/router';
import { csrf, rateLimit } from './shared/security';
import { createTotpRouter } from './totp/router';

export { authErrorHandler, saveSession } from './shared/http';

export function createAuthRouter(auth: AuthRuntime): Router {
  const router = Router();

  router.use(disableCaching);

  if (auth.config.singlePasskeySignup === 'off') {
    router.all(
      [
        passkeyRecoveryContracts.resume.path,
        passkeyRecoveryContracts.request.path,
        passkeyRecoveryContracts.verify.path,
        replacementContracts.checklist.path,
      ],
      (_request, response) => response.status(404).json({ error: 'not_found' }),
    );
  }

  router.use(auth.requireInitialized);
  router.use(restrictLocalAgent);
  router.use(rateLimit(auth.requestLimits, auth.config));
  const recovery = auth.controllers.passkeys.recovery;

  routes.register(
    router,
    [
      {
        contract: passkeyRecoveryContracts.resume,
        handler: recovery.resume,
        beforeValidation: [json({ limit: '32kb' })],
      },
    ],
    recovery,
  );
  router.use(csrf(auth.config));
  router.use(json({ limit: '32kb' }));

  if (auth.config.authOrigin) {
    router.use((request, _response, next) => {
      const host = request.get('host');
      const vaultHost = new URL(auth.config.origin).host;
      const appHost = auth.config.appOrigin && new URL(auth.config.appOrigin).host;
      const registration = /^\/passkeys\/registration\//.test(request.path);
      const signInOnly = publicSignInOnly.has(request.path) || /^\/passkeys\/authentication\//.test(request.path);
      const onVault = host === vaultHost;
      const onApp = host === appHost;
      const anonymousApp = onApp && !request.user;
      const registrationDenied = registration && (onVault || anonymousApp);
      const loginDenied = signInOnly && (onApp || onVault);

      if (registrationDenied || loginDenied) {
        next(new AuthHttpError(403, 'permission_denied'));

        return;
      }

      next();
    });
    router.post('/handoff/step-up', (request, response) => auth.handoff.startStepUp(request, response));
    router.post('/handoff/issue', (request, response) => auth.handoff.issueRequest(request, response));
    router.post('/handoff/exchange', (request, response) => auth.handoff.exchangeRequest(request, response));
  }

  router.use(createPasswordRouter(auth.controllers.password, auth.authenticated));
  router.use(createEmailRouter(auth.controllers.email, auth.authenticated));
  router.use(createGoogleRouter(auth.controllers.google, auth.authenticated));
  router.use(createTotpRouter(auth.controllers.totp, auth.authenticated));
  router.use(createRecoveryRouter(auth.controllers.recovery));
  router.use(createDeviceRouter(auth.controllers.devices, auth.authenticated));
  router.use(createMethodRouter(auth.controllers.methods, auth.authenticated));
  router.use(createSessionRouter(auth.controllers.sessions, auth.authenticated));
  router.use(createPasskeyRouter(auth.controllers.passkeys, auth.authenticated));

  return router;
}

const publicSignInOnly = new Set([
  '/password/sign-up',
  '/password/sign-in',
  '/password/verify',
  '/password/reset/request',
  '/password/reset/complete',
  '/recovery/request',
  '/recovery/verify',
]);

function restrictLocalAgent(request: Request, _response: Response, next: NextFunction): void {
  const readsSession = request.method === 'GET' && request.path === '/session';
  const logsOut = request.method === 'POST' && request.path === '/logout';
  const readsVaultCredentials = request.method === 'GET' && request.path === '/passkeys/vault-credentials';
  const allowed = readsSession || logsOut || readsVaultCredentials;

  next(request.user?.method === 'local-agent' && !allowed ? new AuthHttpError(403, 'permission_denied') : undefined);
}

export function localAgentRouter(auth: AuthRuntime): Router {
  const router = Router();

  router.use(disableCaching, auth.requireInitialized, rateLimit(auth.requestLimits, auth.config), csrf(auth.config));
  router.use(json({ limit: '32kb' }));
  router.get('/status', auth.authenticated(), (request, response) =>
    auth.controllers.sessions.agentStatus(request, response),
  );
  router.use(createAgentApprovalRouter(auth.controllers.devices));

  return router;
}

function disableCaching(_request: Request, response: Response, next: NextFunction): void {
  response.setHeader('Cache-Control', 'no-store');
  next();
}
