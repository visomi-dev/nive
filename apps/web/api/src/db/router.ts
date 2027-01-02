import { isSyncActivityRequest, legacyVaultProduct, vaultPolicy, vaultProductSchema } from '@visomi-stack/shared-db';
import type { BackupObjects } from '@visomi-stack/backend-db';
import { AuthHttpError, HttpError, routes } from '@visomi-stack/web-backend-shared';
import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import { Router, json } from 'express';

import { Access } from '../access/service';
import { listVaultWorkspaces } from '../access/vault-directory';
import { vaultPasskeyContracts } from '../auth/passkeys/contract';
import { createVaultPasskeyRouter } from '../auth/passkeys/router';
import type { AuthRuntime } from '../auth/runtime';
import { requireFull } from '../auth/shared/identity';
import { csrf, rateLimit } from '../auth/shared/security';
import { householdContracts } from '../household/contracts';
import { registerHouseholdRoutes } from '../household/router';
import { registerRuntimeHouseholdInvites, runtimeHouseholdInvitesContract } from '../household/runtime-invites';
import { registerRuntimePaymentReminders, runtimePaymentContract } from '../notifications/runtime-payment-reminders';

import {
  vaultDeleteContract,
  vaultSetupContract,
  vaultWorkspacesContract,
  vaultWorkspaceProductContract,
  persistenceContracts as contracts,
} from './contracts';
import { vaultContracts } from './vault-contracts';
import { registerVaultRoutes } from './vault-router';
import { PersistenceMaintenance } from './maintenance';
import { productAware } from './vault-product';
import { registerVaultSpaceUsage, vaultSpaceUsageContract } from './vault-space-usage';

export const actor = (request: Request) => ({
  sessionId: request.sessionID,
  principal: requireFull(request.user),
  productAware: productAware(request),
});

export const target = (params: { tenantId: string; scopeId: string }) => ({
  tenantId: params.tenantId,
  scopeId: params.scopeId,
});

export const errors: ErrorRequestHandler = (error, _request, _response, next) => {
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

export function persistenceGuards(
  auth: Pick<AuthRuntime, 'config' | 'requestLimits' | 'requireInitialized' | 'requireVerifiedSession'>,
  surface: 'vault' | 'documents' | 'assistant' = 'vault',
) {
  const guards = Router();
  const byAddress = rateLimit(auth.requestLimits, auth.config, `${surface}-address`);
  const byAccount = rateLimit(auth.requestLimits, auth.config, `${surface}-account`);

  guards.use(auth.requireVerifiedSession, csrf(auth.config), requireSameOriginBrowser);
  guards.use(((error, request, response, next) => {
    // An unverified session or a rejected browser request cannot spend an account's budget.
    byAddress(request, response, (limitError) => next(limitError ?? error));
  }) satisfies ErrorRequestHandler);

  if (surface === 'vault') {
    const activity = rateLimit(auth.requestLimits, auth.config, 'vault-activity');

    guards.use((request, response, next) =>
      (isSyncActivityRequest(request) ? activity : byAccount)(request, response, next),
    );
  } else {
    guards.use(byAccount);
  }

  return [
    (_request: Request, response: Response, next: NextFunction) => {
      response.set('cache-control', 'no-store');
      next();
    },
    auth.requireInitialized,
    guards,
  ];
}

function requireSameOriginBrowser(request: Request, _response: Response, next: NextFunction): void {
  const site = request.get('sec-fetch-site');

  // A top-level cross-origin GET can carry a SameSite=Lax session cookie.
  // Native clients and direct navigation may omit the header or report "none".
  next(site === 'cross-site' || site === 'same-site' ? new AuthHttpError(403, 'csrf_invalid') : undefined);
}

export const vaultPath = '/vault';
export const vaultApiContracts = [
  ...Object.values(contracts),
  vaultWorkspacesContract,
  vaultWorkspaceProductContract,
  vaultSetupContract,
  vaultDeleteContract,
  ...Object.values(vaultContracts),
  runtimePaymentContract,
  vaultSpaceUsageContract,
  ...Object.values(householdContracts),
  runtimeHouseholdInvitesContract,
  ...Object.values(vaultPasskeyContracts).map((contract) => ({
    ...contract,
    path: `/unlock-passkeys${contract.path === '/' ? '' : contract.path}`,
  })),
].map((contract) => ({ ...contract, path: `${vaultPath}${contract.path}` }));

export function createVaultRouter(
  auth: AuthRuntime,
  {
    household,
    paymentsEnabled,
    vaultSpaceWarning,
    vaultHistoryCleanup,
  }: {
    household: { blocks: boolean; accounts: boolean };
    paymentsEnabled: boolean;
    vaultSpaceWarning: boolean;
    vaultHistoryCleanup: boolean;
  },
  objects?: BackupObjects,
) {
  const router = Router();
  const access = Access.vault(auth.database, household.blocks, household.accounts);
  const maintenance = new PersistenceMaintenance(access, objects);

  router.use(...persistenceGuards(auth));
  router.use(
    [
      '/tenants/:tenantId/scopes/:scopeId/domains/:domain/sync',
      '/tenants/:tenantId/scopes/:scopeId/domains/:domain/devices',
    ],
    json({ limit: '2mb' }),
  );
  router.use(json({ limit: '32kb' }));

  router.use('/unlock-passkeys', createVaultPasskeyRouter(auth.controllers.passkeys, auth.authenticated));

  routes.register(router, [
    {
      contract: vaultWorkspacesContract,
      handler: async (req, res, value) => {
        const result = await listVaultWorkspaces(access, actor(req), value.query);

        return res.json(result);
      },
    },
    {
      contract: vaultWorkspaceProductContract,
      handler: async (req, res, { params }) => {
        const result = await access.withScope(actor(req), params, 'read', async ({ tenant }) => ({
          product: vaultProductSchema.parse(tenant.product),
        }));

        return res.json(result);
      },
    },
    {
      contract: contracts.maintenance,
      handler: async (req, res, value) => {
        const result = await maintenance.run(actor(req), target(value.params), value.params.domain, value.body, true);

        return res.json(result);
      },
    },
    {
      contract: contracts.policy,
      handler: (request, response) =>
        response.json({
          ...(!productAware(request) && { policy: vaultPolicy(legacyVaultProduct) }),
          origin: auth.config.origin,
          rpId: auth.config.vaultRpId,
          ...(objects ? { objectBackups: true } : {}),
        }),
    },
    {
      contract: vaultDeleteContract,
      handler: async (req, res, value) => {
        const result = await maintenance.deleteVault(
          actor(req),
          value.params,
          value.body.confirmScopeId,
          (scopeId) =>
            void auth.realtimePublisher?.notifyVault?.(scopeId, 'private-resources', 0).catch(() => undefined),
        );

        return res.json(result);
      },
    },
    {
      contract: vaultSetupContract,
      handler: async (req, res, value) => {
        if (!objects) {
          throw new HttpError(503, 'vault_backup_unavailable');
        }

        const result = await access.startVault(actor(req), value.body);

        if (!result || productAware(req)) {
          return res.json(result);
        }

        return res.json({ tenantId: result.tenantId, scopeId: result.scopeId });
      },
    },
  ]);
  registerVaultRoutes(router, access, auth, objects, auth.realtimePublisher);
  registerRuntimePaymentReminders(router, access, auth.database, paymentsEnabled);
  registerVaultSpaceUsage(router, access, vaultSpaceWarning, vaultHistoryCleanup);
  registerRuntimeHouseholdInvites(router, access);
  registerHouseholdRoutes(router, access, auth.realtimePublisher);

  router.use(errors);

  return router;
}
