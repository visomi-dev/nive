import { defineRoute } from '@visomi-stack/web-backend-shared';
import { z } from 'zod';
import {
  exampleVaultWorkspacePageSchema,
  productPolicySchema,
  vaultProductSchema,
  vaultWorkspacePageSchema,
  vaultWorkspaceTargetSchema,
  vaultWorkspaceKindSchema,
} from '@visomi-stack/shared-db';

import { targetSchema } from '../access/contracts';
import { commonErrors, cookieSecurity, csrfSecurity } from '../auth/shared/contracts';

import { maintenanceSchema } from './maintenance';

const params = targetSchema.extend({ domain: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/) });
const changed = z.strictObject({ changed: z.literal(true) });
const response = (schema: z.ZodType) => ({
  ...commonErrors,
  200: {
    description: 'Authorized result. Response fields are explicitly projected; this does not grant key possession.',
    content: { 'application/json': { schema } },
  },
});
const base = {
  tags: ['persistence'],
  security: csrfSecurity,
  description:
    'Vault requires a verified session, configured Origin and CSRF for mutations, and current vault authority.',
};
const path = '/tenants/:tenantId/scopes/:scopeId';

export const persistenceContracts = {
  maintenance: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/domains/:domain/maintenance`,
    operationId: 'persistence_maintenance',
    summary: 'Run a bounded owner-authorized retention batch using the fixed product policy',
    request: z.object({ params, body: maintenanceSchema }),
    responses: response(
      z.strictObject({
        receipts: z.number().int().nonnegative(),
        scrubbed: z.number().int().nonnegative(),
        purged: z.number().int().nonnegative(),
        events: z.number().int().nonnegative(),
        tombstones: z.number().int().nonnegative(),
        challenges: z.number().int().nonnegative(),
        abandonedObjects: z.number().int().nonnegative().optional(),
        publishedObjects: z.number().int().nonnegative().optional(),
      }),
    ),
  }),
  policy: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: '/policy',
    operationId: 'persistence_policy',
    summary: 'Read the vault origin and backup capabilities',
    request: z.object({}),
    responses: response(
      z.strictObject({
        policy: productPolicySchema.optional(),
        origin: z.url(),
        rpId: z.string(),
        objectBackups: z.literal(true).optional(),
      }),
    ),
  }),
};

export const vaultWorkspacesContract = defineRoute({
  ...base,
  security: cookieSecurity,
  method: 'get',
  path: '/workspaces',
  operationId: 'vault_workspaces',
  summary: 'List initialized vaults visible to the verified account and indicate pending personal setup it owns',
  request: z.object({
    query: z.strictObject({
      after: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25),
      includeDeleting: z.literal('true').optional(),
    }),
  }),
  responses: response(z.union([exampleVaultWorkspacePageSchema, vaultWorkspacePageSchema])),
});

export const vaultSetupContract = defineRoute({
  ...base,
  method: 'post',
  path: '/workspaces/setup',
  operationId: 'vault_start_setup',
  summary: 'Resume a pending setup or reserve a vault workspace',
  request: z.object({
    body: z.strictObject({ additional: z.literal(true).optional(), kind: vaultWorkspaceKindSchema.optional() }),
  }),
  responses: response(z.union([targetSchema, vaultWorkspaceTargetSchema]).nullable()),
});

export const vaultWorkspaceProductContract = defineRoute({
  ...base,
  security: cookieSecurity,
  method: 'get',
  path: `/workspaces/:tenantId/:scopeId/product`,
  operationId: 'vault_workspace_product',
  summary: 'Read the authorized workspace protocol identity',
  request: z.object({ params: targetSchema }),
  responses: response(z.strictObject({ product: vaultProductSchema })),
});

export const vaultDeleteContract = defineRoute({
  ...base,
  method: 'delete',
  path: '/workspaces/:tenantId/:scopeId',
  operationId: 'vault_delete',
  summary: 'Delete the selected owner-controlled vault and its backups',
  request: z.object({ params: targetSchema, body: z.strictObject({ confirmScopeId: z.uuid() }) }),
  responses: response(changed),
});
