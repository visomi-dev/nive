import {
  vaultSpaceUsageBody,
  vaultSpaceUsageRequestSchema,
  vaultSpaceUsageResponseSchema,
  vaultSpaceUsageRoute,
  type VaultSpaceUsage,
} from '@visomi-stack/shared-db';
import { defineRoute, routes } from '@visomi-stack/web-backend-shared';
import type { Router } from 'express';
import { z } from 'zod';

import { targetSchema } from '../access/contracts';
import type { Access } from '../access/service';
import { commonErrors, csrfSecurity } from '../auth/shared/contracts';
import { requireFull } from '../auth/shared/identity';

import { readOpaqueUsage } from './opaque';
import { authorizeSyncDevice } from './sync-device';
import { VaultAccess } from './vault-access';
import { productAware } from './vault-product';

export const vaultSpaceUsageContract = defineRoute({
  method: 'post',
  path: vaultSpaceUsageRoute,
  operationId: 'vault_spaceUsage',
  summary: 'Read vault space usage from an enrolled device',
  tags: ['vault'],
  security: csrfSecurity,
  request: z.object({ params: targetSchema, body: vaultSpaceUsageRequestSchema }),
  responses: {
    ...commonErrors,
    200: {
      description: 'Quota usage and cleanup availability, or an explicit disabled status.',
      content: { 'application/json': { schema: vaultSpaceUsageResponseSchema } },
    },
  },
});

export function registerVaultSpaceUsage(
  router: Router,
  access: Access,
  enabled: boolean,
  historyCleanupEnabled: boolean,
) {
  const vault = new VaultAccess(access);
  const policy = vault.policy('private-resources');

  routes.register(router, [
    {
      contract: vaultSpaceUsageContract,
      handler: async (request, response, { params, body }) => {
        const actor = {
          sessionId: request.sessionID,
          principal: requireFull(request.user),
          productAware: productAware(request),
        };
        const result = await access.withScope(actor, params, 'read', async (context): Promise<VaultSpaceUsage> => {
          await authorizeSyncDevice(vault, context, policy, {
            authorization: body.authorization,
            // The vault POST guard validates the session CSRF token before this route.
            body: vaultSpaceUsageBody(body.version, request.session.csrf!),
          });

          if (!enabled) {
            return { enabled: false };
          }

          const { bytes } = await readOpaqueUsage(context, policy.domain);

          return { usedBytes: bytes, limitBytes: policy.quotas.maxScopeBytes, historyCleanupEnabled };
        });

        return response.json(result);
      },
    },
  ]);
}
