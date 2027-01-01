import type { RealtimePublisher } from '@visomi-stack/backend-shared';
import { routes } from '@visomi-stack/web-backend-shared';
import type { Request, Router } from 'express';

import type { Access } from '../access/service';
import { requireFull, requireFullBrowser } from '../auth/shared/identity';
import { pairingOrigin } from '../db/pairing-origin';
import { productAware } from '../db/vault-product';

import { householdDomain, householdContracts as contracts } from './contracts';
import { HouseholdVault } from './household';

function actor(request: Request, browser = true) {
  return {
    sessionId: request.sessionID,
    principal: browser ? requireFullBrowser(request.user) : requireFull(request.user),
    productAware: productAware(request),
  };
}

export function registerHouseholdRoutes(router: Router, access: Access, realtime?: RealtimePublisher) {
  const vault = new HouseholdVault(access);
  const recheck = (scopeId: string) => void realtime?.notifyVault?.(scopeId, householdDomain, 0).catch(() => undefined);

  routes.register(router, [
    {
      contract: contracts.participants,
      handler: async (req, res, { params, body }) => {
        const result = await vault.participants(
          actor(req, false),
          params,
          body.authorization,
          // The vault POST guard validates the session CSRF token before this route.
          req.session.csrf!,
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.self,
      handler: async (req, res, { params }) => {
        const result = await vault.self(actor(req, false), params);

        return res.json(result);
      },
    },
    {
      contract: contracts.directory,
      handler: async (req, res, { params }) => {
        const result = await vault.directory(actor(req), params);

        return res.json(result);
      },
    },
    {
      contract: contracts.invite,
      handler: async (req, res, { params, body }) => {
        const result = await vault.createInvite(actor(req), params, body);

        return res.json(result);
      },
    },
    {
      contract: contracts.cancel,
      handler: async (req, res, { params }) => {
        const result = await vault.revokeInvite(actor(req), params);

        return res.json(result);
      },
    },
    {
      contract: contracts.enrollment,
      handler: async (req, res, { params, body }) => {
        const result = await vault.enroll(actor(req), params, body, pairingOrigin(req));

        return res.json(result);
      },
    },
    {
      contract: contracts.review,
      handler: async (req, res, { params }) => {
        const result = await vault.review(actor(req), params);

        return res.json(result);
      },
    },
    {
      contract: contracts.origin,
      handler: async (req, res, { params }) => {
        const result = await vault.origin(actor(req), params);

        return res.json(result);
      },
    },
    {
      contract: contracts.code,
      handler: async (req, res, { params, body }) => {
        const result = await vault.review(actor(req), params, body);

        return res.json(result);
      },
    },
    {
      contract: contracts.approve,
      handler: async (req, res, { params, body }) => {
        const { approval, ownerId } = await vault.approve(actor(req), params, body);

        recheck(params.scopeId);
        void realtime?.notifyVaultPairing?.(ownerId).catch(() => undefined);

        return res.json(approval);
      },
    },
    {
      contract: contracts.role,
      handler: async (req, res, { params, body }) => {
        const result = await vault.setRole(actor(req), params, body.role);

        recheck(params.scopeId);

        return res.json(result);
      },
    },
    {
      contract: contracts.removal,
      handler: async (req, res, { params }) => {
        const result = await vault.removal(actor(req), params);

        return res.json(result);
      },
    },
    {
      contract: contracts.remove,
      handler: async (req, res, { params, body }) => {
        const result = await vault.remove(actor(req), params, body);

        recheck(params.scopeId);

        return res.json(result);
      },
    },
  ]);
}
