import type { BackupObjects } from '@visomi-stack/backend-db';
import type { RealtimePublisher } from '@visomi-stack/backend-shared';
import { syncProtocol } from '@visomi-stack/shared-db';
import { HttpError, routes } from '@visomi-stack/web-backend-shared';
import type { Router, Request, RequestHandler } from 'express';

import type { Access } from '../access/service';
import { listVaultPairings } from '../access/vault-directory';
import { requireRecoveryAuthentication } from '../auth/shared/security';
import type { AuthRuntime } from '../auth/runtime';
import { requireFull, requireFullBrowser } from '../auth/shared/identity';

import { KeyDevices } from './devices';
import { readRecoveryDeferral } from './recovery-deferral';
import { pairingOrigin } from './pairing-origin';
import { readRecoveryCopies } from './recovery-copies';
import { replaceRecovery } from './recovery-replacement';
import { OpaqueSync } from './opaque';
import { vaultContracts as contracts } from './vault-contracts';
import { productAware } from './vault-product';

const actor = (req: Request, browser = false) => ({
  sessionId: req.sessionID,
  principal: browser ? requireFullBrowser(req.user) : requireFull(req.user),
  productAware: productAware(req),
});

const target = ({ tenantId, scopeId }: { tenantId: string; scopeId: string }) => ({ tenantId, scopeId });

const rejectUnsupportedSync: RequestHandler = (req, _res, next) => {
  requireFull(req.user);
  const { protocol, protocols } = req.body ?? {};

  if (
    (Number.isInteger(protocol) && protocol !== syncProtocol) ||
    (Array.isArray(protocols) &&
      protocols.length > 0 &&
      protocols.every(Number.isInteger) &&
      !protocols.includes(syncProtocol))
  ) {
    throw new HttpError(400, 'sync_protocol_unsupported');
  }

  next();
};

export function registerVaultRoutes(
  router: Router,
  access: Access,
  auth: Pick<AuthRuntime, 'config' | 'flows'>,
  objects?: BackupObjects,
  realtime?: RealtimePublisher,
) {
  const devices = new KeyDevices(access);
  const sync = new OpaqueSync(access, objects, realtime?.notifyVault, undefined, realtime?.notifyVaultPairing);
  // Zero requests reconciliation of signed membership without advertising a note cursor.
  const notifyMembership = ({ scopeId, domain }: { scopeId: string; domain: string }) =>
    void realtime?.notifyVault?.(scopeId, domain, 0).catch(() => undefined);
  const notifyPairing = (ownerId: string) => void realtime?.notifyVaultPairing?.(ownerId).catch(() => undefined);

  routes.register(router, [
    {
      contract: contracts.recoveryAuthentication,
      handler: (req, res) => {
        requireRecoveryAuthentication(requireFull(req.user));

        return res.json({ confirmed: true });
      },
    },
    {
      contract: contracts.recoveryCopies,
      handler: async (req, res, { params }) => {
        res.set('Cache-Control', 'private, no-store').vary('Cookie');
        const session = actor(req);
        const scopeTarget = target(params);

        requireRecoveryAuthentication(session.principal);

        // Denied scopes must not expose or consume quota. Release the connection before counting,
        // then recheck access in the transaction that reads the copies.
        await access.withScope(session, scopeTarget, 'read', async () => undefined);

        await auth.flows.limit('vault-recovery-copies', session.principal.id, 5);

        const result = await access.withScope(session, scopeTarget, 'read', (scope) =>
          readRecoveryCopies(scope, params.domain),
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.pairings,
      handler: async (req, res) => {
        const result = await listVaultPairings(access, actor(req));

        return res.json(result);
      },
    },
    {
      contract: contracts.publishPairing,
      handler: async (req, res, value) => {
        const result = await devices.publishPairing(actor(req), value.params, value.body, pairingOrigin(req));

        notifyPairing(result.ownerId);

        return res.json(result);
      },
    },
    {
      contract: contracts.readPairing,
      handler: async (req, res, value) => {
        const proof = await devices.readPairing(actor(req), target(value.params), value.params.id);

        return res.json(proof);
      },
    },
    {
      contract: contracts.pairingOrigin,
      handler: async (req, res, { params }) => {
        const result = await devices.readPairingOrigin(actor(req), target(params), params.id);

        return res.json(result);
      },
    },
    {
      contract: contracts.cancelPairing,
      handler: async (req, res, value) => {
        const session = actor(req);
        const result = await devices.cancelPairing(session, target(value.params), value.params.id);

        notifyPairing(session.principal.id);

        return res.json(result);
      },
    },
    {
      contract: contracts.readPairingCode,
      handler: async (req, res, value) => {
        const exchange = await devices.readPairingCode(actor(req), target(value.params), value.params.id);

        return res.json(exchange);
      },
    },
    {
      contract: contracts.writePairingCode,
      handler: async (req, res, value) => {
        const session = actor(req);
        const result = await devices.writePairingCode(session, target(value.params), value.params.id, value.body);

        notifyPairing(session.principal.id);

        return res.json(result);
      },
    },
    {
      contract: contracts.request,
      handler: async (req, res, value) => {
        const result = await devices.request(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.bootstrap,
      handler: async (req, res, value) => {
        const result = await devices.bootstrap(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
          { origin: auth.config.origin },
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.approve,
      handler: async (req, res, value) => {
        const { approval, ownerId } = await devices.approve(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
          auth.config.origin,
        );

        notifyPairing(ownerId);
        notifyMembership(value.params);

        return res.json(approval);
      },
    },
    {
      contract: contracts.bootstrapDeferred,
      handler: async (req, res, { params, body }) => {
        const session = actor(req, true);
        const result = await devices.bootstrap(session, target(params), params.domain, body, {
          origin: auth.config.origin,
          deferred: true,
        });

        return res.json(result);
      },
    },
    {
      contract: contracts.recoveryDeferral,
      handler: async (req, res, { params }) => {
        res.set('Cache-Control', 'private, no-store').vary('Cookie');
        const session = actor(req, true);
        const result = await readRecoveryDeferral(access, session, target(params), params.domain);

        return res.json(result);
      },
    },
    {
      contract: contracts.roster,
      handler: async (req, res, value) => {
        const result = await devices.roster(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.delivery,
      handler: async (req, res, value) => {
        const result = await devices.deliveryFor(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.params.id,
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.revoke,
      handler: async (req, res, value) => {
        const { response } = await devices.changeMembership(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
          'revoke',
        );

        notifyMembership(value.params);

        return res.json(response);
      },
    },
    {
      contract: contracts.rotate,
      handler: async (req, res, value) => {
        const { response, objectBackup } = await devices.changeMembership(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
          'rotate',
        );

        notifyMembership(value.params);

        if (objectBackup) {
          notifyPairing(value.body.payload.ownerId);
        }

        return res.json(response);
      },
    },
    {
      contract: contracts.replaceRecovery,
      handler: async (req, res, { params, body }) => {
        const response = await replaceRecovery(access, actor(req), params, body);

        notifyMembership(params);
        notifyPairing(body.rotate.payload.ownerId);

        return res.json(response);
      },
    },
    {
      contract: contracts.pull,
      beforeValidation: [rejectUnsupportedSync],
      handler: async (req, res, value) => {
        const result = await sync.read(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
          req.session.csrf,
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.activity,
      handler: async (req, res, { params, body }) => {
        res.set('Cache-Control', 'private, no-store').vary('Cookie');
        const session = actor(req, true);
        const result = await sync.activity(session, target(params), params.domain, body, req.session.csrf);

        return res.json(result);
      },
    },
    {
      contract: contracts.checkpoint,
      handler: async (req, res, value) => {
        const result = await sync.checkpoints.publish(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
        );

        return res.json(result);
      },
    },
    {
      contract: contracts.push,
      beforeValidation: [rejectUnsupportedSync],
      handler: async (req, res, value) => {
        const result = await sync.write(
          actor(req),
          { tenantId: value.params.tenantId, scopeId: value.params.scopeId },
          value.params.domain,
          value.body,
        );

        return res.json(result);
      },
    },
  ]);
}
