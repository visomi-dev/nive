import { hasPushRecipient } from '@nive/backend-notifications';
import type { Database } from '@visomi-stack/backend-db';
import {
  runtimePaymentBody,
  runtimePaymentRequestSchema,
  runtimePaymentResponseSchema,
  runtimePaymentRoute,
  runtimePaymentVersion,
  type RuntimePaymentCommand,
} from '@visomi-stack/shared-db';
import { defineRoute, HttpError, routes } from '@visomi-stack/web-backend-shared';
import type { Router } from 'express';
import { z } from 'zod';

import { targetSchema } from '../access/contracts';
import type { Access } from '../access/service';
import { commonErrors, csrfSecurity } from '../auth/shared/contracts';
import { requireFull, type Transaction } from '../auth/shared/identity';
import { authorizeSyncDevice } from '../db/sync-device';
import { VaultAccess } from '../db/vault-access';
import { productAware } from '../db/vault-product';

import { PaymentReminders } from './payment-reminders';

export const runtimePaymentContract = defineRoute({
  method: 'post',
  path: runtimePaymentRoute,
  operationId: 'notifications_runtimePaymentReminders',
  summary: 'Manage payment reminders from an enrolled local runtime',
  tags: ['notifications'],
  security: csrfSecurity,
  request: z.object({ params: targetSchema, body: runtimePaymentRequestSchema }),
  responses: {
    ...commonErrors,
    200: {
      description: 'Reminder schedules and account notification availability.',
      content: { 'application/json': { schema: runtimePaymentResponseSchema } },
    },
  },
});

export function registerRuntimePaymentReminders(
  router: Router,
  access: Access,
  database: Database,
  paymentsConfigured: boolean,
) {
  const vault = new VaultAccess(access);
  const policy = vault.policy('private-resources');
  const payments = new PaymentReminders(database);

  routes.register(router, [
    {
      contract: runtimePaymentContract,
      handler: async (request, response, { params, body }) => {
        const principal = requireFull(request.user);

        if (principal.method !== 'local-agent') {
          throw new HttpError(403, 'permission_denied');
        }

        const result = await access.withScope(
          { sessionId: request.sessionID, principal, productAware: productAware(request) },
          params,
          'write',
          async (context) => {
            if (context.tenant.vaultKind !== 'personal' || !context.membership.owner || !context.scope.objectBackup) {
              throw new HttpError(403, 'scope_access_denied');
            }

            const { command, authorization, version } = body;
            const { localAgent, registry } = await authorizeSyncDevice(vault, context, policy, {
              authorization,
              body: runtimePaymentBody(version, command, request.session.csrf),
            });

            if (!localAgent) {
              throw new HttpError(403, 'device_approval_required');
            }

            if (registry.phase !== 'ready') {
              throw new HttpError(409, 'rotation_required');
            }

            if (!paymentsConfigured && command.action !== 'list' && command.action !== 'remove') {
              throw new HttpError(503, 'payment_reminders_unavailable');
            }

            const hasNotifications = await hasPushRecipient(context.tx, principal.id);
            const paymentResult = await manage(payments, context.tx, principal.id, command);

            return { version: runtimePaymentVersion, enabled: paymentsConfigured, hasNotifications, ...paymentResult };
          },
        );

        return response.json(result);
      },
    },
  ]);
}

async function manage(payments: PaymentReminders, tx: Transaction, userId: string, command: RuntimePaymentCommand) {
  switch (command.action) {
    case 'list': {
      const reminders = await payments.list(userId, tx);

      return { reminders };
    }
    case 'save': {
      const reminder = await payments.save(tx, userId, command.reference, command.schedule);

      return { reminders: [reminder] };
    }
    case 'remove':
      await payments.remove(tx, userId, command.reference);

      return { reminders: [] };
    default: {
      const { reminder, reviewed } = await payments.action(tx, userId, command.reference, command.action);

      return { reminders: reminder ? [reminder] : [], reviewed };
    }
  }
}
