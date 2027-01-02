import { HttpError, routes } from '@visomi-stack/web-backend-shared';
import { Router, json, type Request, type RequestHandler } from 'express';

import { authErrorHandler } from '../auth/shared/http';
import type { AuthRuntime } from '../auth/runtime';
import { requireFullBrowser } from '../auth/shared/identity';
import { digest } from '../auth/shared/secrets';
import { csrf, rateLimit, requireVaultOrigin } from '../auth/shared/security';
import { productAware } from '../db/vault-product';

import { pushContracts } from './contract';
import { paymentContracts } from './payment-contract';
import { PaymentReminders } from './payment-reminders';
import type { PushNotifications } from './service';

function actor(request: Request) {
  return requireFullBrowser(request.user);
}

export function createPushRouter(auth: AuthRuntime, push: PushNotifications, paymentsConfigured: boolean): Router {
  const router = Router();
  const payments = new PaymentReminders(auth.database);
  const browser: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'private, no-store').vary('Cookie');
    actor(request);

    const site = request.get('sec-fetch-site');

    if (request.get('host') !== new URL(auth.config.origin).host || site === 'cross-site' || site === 'same-site') {
      throw new HttpError(403, 'permission_denied');
    }

    next();
  };
  const configured: RequestHandler = (_request, _response, next) => {
    push.requireConfigured();
    next();
  };
  const requirePaymentsConfigured: RequestHandler = (_request, _response, next) => {
    if (!paymentsConfigured) {
      throw new HttpError(503, 'payment_reminders_unavailable');
    }

    next();
  };
  const origin: RequestHandler = (request, _response, next) => {
    requireVaultOrigin(request, auth.config);
    next();
  };
  const testBudget: RequestHandler = async (request, response, next) => {
    const subject = digest(auth.config.secret, 'push-test', actor(request).id);
    const { totalHits } = await auth.requestLimits.increment(`push-test:${subject}`);

    if (totalHits > 2) {
      response.set('Retry-After', '60');

      throw new HttpError(429, 'rate_limited');
    }

    next();
  };
  const guards = [auth.requireInitialized, browser, rateLimit(auth.requestLimits, auth.config, 'vault-account')];
  const ownedMutation = [...guards, csrf(auth.config), origin];
  const mutation = [...ownedMutation, configured];
  const readJson = json({ limit: '4kb' });
  const paymentMutation = [...ownedMutation, requirePaymentsConfigured, readJson];

  routes.register(router, [
    {
      contract: pushContracts.status,
      beforeValidation: guards,
      handler: async (request, response) => {
        const status = await push.status(request.sessionID, actor(request).id);

        return response.json(paymentsConfigured ? { ...status, paymentReminders: true } : status);
      },
    },
    {
      contract: pushContracts.register,
      beforeValidation: [...mutation, readJson],
      handler: async (request, response, { body }) => {
        await push.register(request.sessionID, actor(request), body, productAware(request));

        return response.status(204).end();
      },
    },
    {
      contract: pushContracts.remove,
      beforeValidation: mutation,
      handler: async (request, response) => {
        await push.remove(request.sessionID, actor(request).id, productAware(request));

        return response.status(204).end();
      },
    },
    {
      contract: pushContracts.test,
      beforeValidation: [...mutation, testBudget, readJson],
      handler: async (request, response) => {
        await push.test(request.sessionID, actor(request).id);

        return response.status(204).end();
      },
    },
    {
      contract: paymentContracts.list,
      beforeValidation: guards,
      handler: async (request, response) => {
        const reminders = await payments.list(actor(request).id);

        return response.json(reminders);
      },
    },
    {
      contract: paymentContracts.save,
      beforeValidation: paymentMutation,
      handler: async (request, response, { params, body }) => {
        const principal = actor(request);
        const reminder = await payments.withOwner(request.sessionID, principal, (tx) =>
          payments.save(tx, principal.id, params.reference, body),
        );

        return response.json(reminder);
      },
    },
    {
      contract: paymentContracts.remove,
      beforeValidation: ownedMutation,
      handler: async (request, response, { params }) => {
        const principal = actor(request);

        await payments.withOwner(request.sessionID, principal, (tx) =>
          payments.remove(tx, principal.id, params.reference),
        );

        return response.status(204).end();
      },
    },
    {
      contract: paymentContracts.paid,
      beforeValidation: paymentMutation,
      handler: async (request, response, { params }) => {
        const principal = actor(request);
        const { reminder } = await payments.withOwner(request.sessionID, principal, (tx) =>
          payments.action(tx, principal.id, params.reference, 'paid'),
        );

        return reminder ? response.json(reminder) : response.status(204).end();
      },
    },
    {
      contract: paymentContracts.tomorrow,
      beforeValidation: paymentMutation,
      handler: async (request, response, { params }) => {
        const principal = actor(request);
        const { reminder } = await payments.withOwner(request.sessionID, principal, (tx) =>
          payments.action(tx, principal.id, params.reference, 'tomorrow'),
        );

        return response.json(reminder);
      },
    },
  ]);

  router.use(authErrorHandler);

  return router;
}
