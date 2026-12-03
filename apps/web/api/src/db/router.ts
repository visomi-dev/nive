import type { ProductPolicy } from '@visomi-stack/shared-db';
import type { BackupObjects } from '@visomi-stack/backend-db';
import { HttpError, routes } from '@visomi-stack/web-backend-shared';
import type { ErrorRequestHandler, Request } from 'express';
import { Router, json } from 'express';

import { Access } from '../access/service';
import { registerCloudSharing } from '../example/cloud-sharing';
import type { AuthRuntime } from '../auth/runtime';
import { requireFull } from '../auth/shared/identity';
import { csrf, rateLimit } from '../auth/shared/security';

import {
  exampleVaultDeleteContract,
  exampleVaultSetupContract,
  exampleVaultWorkspacesContract,
  persistenceContracts as contracts,
  persistenceRecordContracts as recordContracts,
} from './contracts';
import { SaasRecords } from './records';
import { registerVaultRoutes } from './vault-router';
import { validatePersistenceComposition } from './composition';
import { PersistenceMaintenance } from './maintenance';
import { cloudChangeRecipients, cloudExamplePolicy, useCloudRecordRole } from './cloud-example';

const actor = (request: Request) => ({ sessionId: request.sessionID, principal: requireFull(request.user) });

const target = (params: { tenantId: string; scopeId: string }) => ({
  tenantId: params.tenantId,
  scopeId: params.scopeId,
});

const errors: ErrorRequestHandler = (error, _request, _response, next) => {
  const type = (error as { type?: string })?.type;

  if (HttpError.is(error)) {
    next(error);
  } else if (type === 'entity.too.large') {
    next(new HttpError(413, 'request_invalid'));
  } else if (type === 'entity.parse.failed') {
    next(new HttpError(400, 'request_invalid'));
  } else {
    next(new HttpError(503, 'persistence_unavailable'));
  }
};

export function createPersistenceRouter(
  auth: AuthRuntime,
  policy: ProductPolicy,
  { objects, harness = false }: { objects?: BackupObjects; harness?: boolean } = {},
) {
  const router = Router();
  const access = new Access(auth.database, validatePersistenceComposition(policy));
  const cloud = policy.product === cloudExamplePolicy.product;
  const publishCloudChange = cloud ? auth.realtimePublisher?.notifyCloud : undefined;
  const records = new SaasRecords(
    access,
    cloud ? useCloudRecordRole : undefined,
    publishCloudChange && { recipients: cloudChangeRecipients, publish: publishCloudChange },
  );
  const maintenance = new PersistenceMaintenance(access, objects);

  router.use((_request, response, next) => {
    response.set('cache-control', 'no-store');
    next();
  });
  router.use(
    auth.requireInitialized,
    auth.requireVerifiedSession,
    rateLimit(auth.requestLimits, auth.config),
    csrf(auth.config),
  );
  router.use(
    [
      '/tenants/:tenantId/scopes/:scopeId/domains/:domain/sync',
      '/tenants/:tenantId/scopes/:scopeId/domains/:domain/devices',
    ],
    json({ limit: '2mb' }),
  );
  router.use(json({ limit: '32kb' }));
  routes.register(router, [
    {
      contract: cloud ? contracts.listWorkspaces : exampleVaultWorkspacesContract,
      handler: async (req, res, value) => {
        const result = await access.listExampleWorkspaces(actor(req), !cloud, value.query);

        return res.json(result);
      },
    },
    {
      contract: contracts.maintenance,
      handler: async (req, res, value) => {
        if (cloud) {
          throw new HttpError(409, 'capability_unavailable');
        }

        const result = await maintenance.run(
          actor(req),
          target(value.params),
          value.params.domain,
          value.body,
          !harness,
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.policy,
      handler: (_request, response) =>
        response.json({
          policy: access.policy,
          origin: auth.config.origin,
          rpId: auth.config.rpId,
          ...(objects ? { objectBackups: true } : {}),
          ...(harness ? { hybridHarness: true } : {}),
        }),
    },
    {
      contract: contracts.createTenant,
      handler: async (req, res) => {
        if (!cloud && !harness && !objects) {
          throw new HttpError(503, 'vault_backup_unavailable');
        }

        const result = await access.createTenant(actor(req));

        return res.json(result);
      },
    },
    {
      contract: contracts.createScope,
      handler: async (req, res, value) => {
        const backup = value.body.objectBackup === true;
        const rootResource = value.body.kind === 'resource' && value.params.scopeId === value.params.tenantId;

        const requiresRootResource = cloud || backup;

        if ((cloud && backup) || (requiresRootResource ? !rootResource : !harness)) {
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
      contract: contracts.member,
      handler: async (req, res, value) => {
        const result = await access.setMember(actor(req), value.params, value.body);

        void publishCloudChange?.(value.body.userId).catch(() => undefined);

        return res.json(result);
      },
    },
    {
      contract: contracts.grant,
      handler: async (req, res, value) => {
        if (
          cloud &&
          (value.params.scopeId === value.params.tenantId || !['viewer', 'blocked'].includes(value.body.role))
        ) {
          throw new HttpError(403, 'scope_access_denied');
        }

        const result = await access.setGrant(actor(req), value.params, value.body);

        void publishCloudChange?.(value.body.userId).catch(() => undefined);

        return res.json(result);
      },
    },
  ]);

  if (cloud || harness) {
    routes.register(router, [
      {
        contract: recordContracts.list,
        handler: async (req, res, value) => {
          const result = await records.list(actor(req), target(value.params), value.params.domain, value.query);

          return res.json(result);
        },
      },
      {
        contract: recordContracts.export,
        handler: async (req, res, value) => {
          const result = await records.list(actor(req), target(value.params), value.params.domain, value.query);

          return res.json(result);
        },
      },
      {
        contract: recordContracts.read,
        handler: async (req, res, value) => {
          const result = await records.read(actor(req), target(value.params), value.params.domain, value.params.id);

          return res.json(result);
        },
      },
      {
        contract: recordContracts.mutate,
        handler: async (req, res, value) => {
          const result = await records.mutate(actor(req), target(value.params), value.params.domain, value.body);

          return res.json(result);
        },
      },
    ]);
  }

  if (cloud) {
    registerCloudSharing(router, access, auth);
  } else {
    routes.register(router, [
      {
        contract: exampleVaultDeleteContract,
        handler: async (req, res, value) => {
          const result = await maintenance.deleteVault(
            actor(req),
            value.params,
            value.body.confirmScopeId,
            (scopeId) => void auth.realtimePublisher?.notifyVault?.(scopeId, 0).catch(() => undefined),
          );

          return res.json(result);
        },
      },
      {
        contract: exampleVaultSetupContract,
        handler: async (req, res, value) => {
          if (!objects) {
            throw new HttpError(503, 'vault_backup_unavailable');
          }

          const result = await access.startExampleVault(actor(req), value.body.additional);

          return res.json(result);
        },
      },
    ]);
    registerVaultRoutes(router, access, objects, auth.realtimePublisher);
  }

  router.use(errors);

  return router;
}
