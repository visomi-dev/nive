import type { BackupObjects } from '@visomi-stack/backend-db';
import { vaultPolicy, legacyVaultProduct } from '@visomi-stack/shared-db';
import { defineRoute, HttpError, routes } from '@visomi-stack/web-backend-shared';
import { json, Router } from 'express';
import { z } from 'zod';

import { grantInputSchema, memberInputSchema, scopeInputSchema, targetSchema } from '../../../src/access/contracts';
import { Access } from '../../../src/access/service';
import type { AuthRuntime } from '../../../src/auth/runtime';
import { commonErrors, cookieSecurity, csrfSecurity } from '../../../src/auth/shared/contracts';
import { persistenceContracts } from '../../../src/db/contracts';
import { PersistenceMaintenance } from '../../../src/db/maintenance';
import { recordMutationSchema, SaasRecords } from '../../../src/db/records';
import { actor, errors, persistenceGuards, target } from '../../../src/db/router';

const path = '/tenants/:tenantId/scopes/:scopeId';
const params = targetSchema.extend({ domain: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/) });
const query = z.strictObject({
  after: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().min(1).max(100).optional(),
});
const record = z.strictObject({
  id: z.uuid(),
  title: z.string(),
  body: z.string(),
  audience: z.enum(['owner', 'scope']),
  revision: z.number().int().positive(),
});
const recordPage = z.strictObject({
  items: z.array(record),
  next: z.uuid().nullable(),
});
const changed = z.strictObject({ changed: z.literal(true) });
const response = (schema: z.ZodType) => ({
  ...commonErrors,
  200: { description: 'Synthetic fixture result', content: { 'application/json': { schema } } },
});
const base = { tags: ['persistence'], security: csrfSecurity };

const contracts = {
  maintenance: {
    ...persistenceContracts.maintenance,
    path: `/fixtures${persistenceContracts.maintenance.path}`,
  },
  createTenant: defineRoute({
    ...base,
    method: 'post',
    path: '/tenants',
    operationId: 'persistence_create_tenant',
    summary: 'Create a product tenant',
    request: z.object({ body: z.strictObject({}) }),
    responses: response(targetSchema),
  }),
  createScope: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/children`,
    operationId: 'persistence_create_scope',
    summary: 'Create an authorized child scope',
    request: z.object({ params: targetSchema, body: scopeInputSchema }),
    responses: response(targetSchema),
  }),
  member: defineRoute({
    ...base,
    method: 'put',
    path: `${path}/members`,
    operationId: 'persistence_member',
    summary: 'Change tenant membership',
    request: z.object({ params: targetSchema, body: memberInputSchema }),
    responses: response(changed),
  }),
  grant: defineRoute({
    ...base,
    method: 'put',
    path: `${path}/grants`,
    operationId: 'persistence_grant',
    summary: 'Set a scoped role or explicit block',
    request: z.object({ params: targetSchema, body: grantInputSchema }),
    responses: response(changed),
  }),
};

const recordContracts = {
  list: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: `${path}/domains/:domain/records`,
    operationId: 'persistence_records',
    summary: 'List or search authorized SaaS records',
    request: z.object({ params, query }),
    responses: response(recordPage),
  }),
  export: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: `${path}/domains/:domain/records/export`,
    operationId: 'persistence_export',
    summary: 'Export a page of authorized SaaS records',
    request: z.object({ params, query }),
    responses: response(recordPage),
  }),
  read: defineRoute({
    ...base,
    security: cookieSecurity,
    method: 'get',
    path: `${path}/domains/:domain/records/:id`,
    operationId: 'persistence_record',
    summary: 'Read an authorized SaaS record',
    request: z.object({ params: params.extend({ id: z.uuid() }) }),
    responses: response(record),
  }),
  mutate: defineRoute({
    ...base,
    method: 'post',
    path: `${path}/domains/:domain/records`,
    operationId: 'persistence_mutation',
    summary: 'Create, replace or delete a SaaS record idempotently',
    request: z.object({ params, body: recordMutationSchema }),
    responses: response(z.strictObject({ id: z.uuid(), revision: z.number().int().positive(), deleted: z.boolean() })),
  }),
};

/** The inline scopes and server-readable records exist only on the isolated integration host. */
export function createPersistenceFixtureRouter(auth: AuthRuntime, objects?: BackupObjects) {
  const router = Router();
  const access = new Access(auth.database, vaultPolicy(legacyVaultProduct));
  const records = new SaasRecords(access);
  const maintenance = new PersistenceMaintenance(access, objects);
  const beforeValidation = [...persistenceGuards(auth), json({ limit: '32kb' })];

  routes.register(router, [
    {
      beforeValidation,
      contract: contracts.createTenant,
      handler: async (req, res) => {
        const result = await access.createTenant(actor(req));

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: contracts.createScope,
      handler: async (req, res, value) => {
        const backup = value.body.objectBackup === true;
        const rootResource = value.body.kind === 'resource' && value.params.scopeId === value.params.tenantId;

        if (backup && !rootResource) {
          throw new HttpError(403, 'scope_access_denied');
        }

        if (backup && !objects) {
          throw new HttpError(503, 'vault_backup_unavailable');
        }

        const result = await access.createScope(actor(req), value.params, value.body, backup);

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: contracts.member,
      handler: async (req, res, value) => {
        const result = await access.setMember(actor(req), value.params, value.body);

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: contracts.grant,
      handler: async (req, res, value) => {
        const result = await access.setGrant(actor(req), value.params, value.body);

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: recordContracts.list,
      handler: async (req, res, value) => {
        const result = await records.list(actor(req), target(value.params), value.params.domain, value.query);

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: recordContracts.export,
      handler: async (req, res, value) => {
        const result = await records.list(actor(req), target(value.params), value.params.domain, value.query);

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: recordContracts.read,
      handler: async (req, res, value) => {
        const result = await records.read(actor(req), target(value.params), value.params.domain, value.params.id);

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: recordContracts.mutate,
      handler: async (req, res, value) => {
        const result = await records.mutate(actor(req), target(value.params), value.params.domain, value.body);

        return res.json(result);
      },
    },
    {
      beforeValidation,
      contract: contracts.maintenance,
      handler: async (req, res, value) => {
        const result = await maintenance.run(actor(req), target(value.params), value.params.domain, value.body);

        return res.json(result);
      },
    },
  ]);
  router.use(errors);

  return router;
}
