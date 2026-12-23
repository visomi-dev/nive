import { routes } from '@visomi-stack/web-backend-shared';
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';

import type { Authorization } from '../shared/authorization';
import { requireFull } from '../shared/identity';

import { combinedPasskeyContracts, passkeysContracts } from './contract';
import type { PasskeysController } from './controller';

export function createPasskeyRouter(
  controller: PasskeysController,
  authenticated: Authorization['authenticated'],
): Router {
  const router = Router();

  routes.register(
    router,
    [
      {
        contract: passkeysContracts.registrationOptions,
        handler: controller.registrationOptions,
        beforeValidation: [enrollmentOnly],
      },
      {
        contract: passkeysContracts.registerPasskey,
        handler: controller.registerPasskey,
        beforeValidation: [enrollmentOnly],
      },
      { contract: passkeysContracts.authenticationOptions, handler: controller.authenticationOptions },
      { contract: passkeysContracts.authenticatePasskey, handler: controller.authenticatePasskey },
      { contract: combinedPasskeyContracts.registrationOptions, handler: controller.combinedRegistrationOptions },
      { contract: combinedPasskeyContracts.register, handler: controller.registerCombined },
      { contract: combinedPasskeyContracts.authenticationOptions, handler: controller.combinedAuthenticationOptions },
      { contract: combinedPasskeyContracts.authenticate, handler: controller.authenticateCombined },
    ],
    controller,
  );
  router.use('/passkeys', authenticated());
  routes.register(
    router,
    [
      { contract: passkeysContracts.listPasskeys, handler: controller.listPasskeys },
      { contract: passkeysContracts.vaultCredentialIds, handler: controller.vaultCredentialIds },
      { contract: passkeysContracts.renamePasskey, handler: controller.renamePasskey },
      { contract: passkeysContracts.revokePasskey, handler: controller.revokePasskey },
    ],
    controller,
  );

  return router;
}

function enrollmentOnly(request: Request, _response: Response, next: NextFunction): void {
  if (request.user && !request.user.grantId) {
    requireFull(request.user);
  }

  next();
}

export function createVaultPasskeyRouter(
  controller: PasskeysController,
  authenticated: Authorization['authenticated'],
): Router {
  const router = Router();

  router.use(authenticated());
  routes.register(
    router,
    [
      {
        contract: { ...passkeysContracts.registrationOptions, path: '/registration/options' },
        handler: controller.vaultRegistrationOptions,
      },
      {
        contract: { ...passkeysContracts.registerPasskey, path: '/registration/verify' },
        handler: controller.registerVaultPasskey,
      },
      {
        contract: { ...passkeysContracts.authenticationOptions, path: '/authentication/options' },
        handler: controller.vaultAuthenticationOptions,
      },
      {
        contract: { ...passkeysContracts.authenticatePasskey, path: '/authentication/verify' },
        handler: controller.verifyVaultPasskey,
      },
      { contract: { ...passkeysContracts.listPasskeys, path: '/' }, handler: controller.listVaultPasskeys },
      { contract: { ...passkeysContracts.renamePasskey, path: '/:id' }, handler: controller.renameVaultPasskey },
      { contract: { ...passkeysContracts.revokePasskey, path: '/:id' }, handler: controller.revokeVaultPasskey },
    ],
    controller,
  );

  return router;
}
