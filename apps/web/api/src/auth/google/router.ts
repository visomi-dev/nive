import { routes } from '@visomi-stack/web-backend-shared';
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';

import { anonymous, type Authorization } from '../shared/authorization';

import { googleAccountContracts as account, googleContracts } from './contract';
import type { GoogleController } from './controller';

export function createGoogleRouter(
  controller: GoogleController,
  authenticated: Authorization['authenticated'],
): Router {
  const router = Router();
  const full = authenticated();

  router.use('/google', (_request, _response, next) => {
    controller.requireEnabled();
    next();
  });
  router.all(/^\/google\/callback$/, (request, response) => {
    if (request.method !== 'GET') {
      response.set('allow', 'GET').sendStatus(405);

      return;
    }

    return controller.callback(request, response);
  });

  routes.register(
    router,
    [
      { contract: googleContracts.startGoogle, handler: controller.startGoogle, beforeValidation: [startAccess] },
      { contract: googleContracts.pendingGoogle, handler: controller.pendingGoogle },
      { contract: googleContracts.verifyGoogleEmail, handler: controller.verifyGoogleEmail },
      { contract: account.cancel, handler: controller.cancel },
      { contract: account.passwordStart, handler: controller.passwordStart },
      { contract: account.passwordVerify, handler: controller.passwordVerify },
      { contract: account.passkeyStart, handler: controller.passkeyStart },
      { contract: account.passkeyOptions, handler: controller.passkeyOptions },
      { contract: account.passkeyAssert, handler: controller.passkeyAssert },
      { contract: account.passkeyComplete, handler: controller.passkeyComplete },
      { contract: googleContracts.unlinkGoogle, handler: controller.unlinkGoogle, beforeValidation: [full] },
    ],
    controller,
  );

  return router;

  function startAccess(request: Request, response: Response, next: NextFunction) {
    const intent: unknown = request.body?.intent;

    switch (intent ?? 'login') {
      case 'login':
        anonymous(request, response, next);
        break;
      case 'link':
      case 'reauth':
        return full(request, response, next);
      default:
        next();
    }
  }
}
