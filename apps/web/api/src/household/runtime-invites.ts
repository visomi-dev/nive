import {
  runtimeHouseholdInvitesRequestSchema,
  runtimeHouseholdInvitesResponseSchema,
  runtimeHouseholdInvitesRoute,
} from '@nive/household/access';
import { defineRoute, HttpError, routes } from '@visomi-stack/web-backend-shared';
import type { Router } from 'express';
import { z } from 'zod';

import { targetSchema } from '../access/contracts';
import type { Access } from '../access/service';
import { commonErrors, csrfSecurity } from '../auth/shared/contracts';
import { requireFull } from '../auth/shared/identity';
import { productAware } from '../db/vault-product';

import { HouseholdVault } from './household';

export const runtimeHouseholdInvitesContract = defineRoute({
  method: 'post',
  path: runtimeHouseholdInvitesRoute,
  operationId: 'household_runtime_invites',
  summary: 'Manage Household invitations from an enrolled local runtime',
  tags: ['persistence'],
  security: csrfSecurity,
  request: z.object({ params: targetSchema, body: runtimeHouseholdInvitesRequestSchema }),
  responses: {
    ...commonErrors,
    200: {
      description: 'Pending invitations, a new invitation, or confirmation of cancellation.',
      content: { 'application/json': { schema: runtimeHouseholdInvitesResponseSchema } },
    },
  },
});

export function registerRuntimeHouseholdInvites(router: Router, access: Access) {
  const vault = new HouseholdVault(access);

  routes.register(router, [
    {
      contract: runtimeHouseholdInvitesContract,
      handler: async (request, response, { params, body }) => {
        const principal = requireFull(request.user);

        if (principal.method !== 'local-agent') {
          throw new HttpError(403, 'permission_denied');
        }

        const actor = { sessionId: request.sessionID, principal, productAware: productAware(request) };
        const result = await vault.runtimeInvites(actor, params, body, request.session.csrf);

        return response.json(result);
      },
    },
  ]);
}
