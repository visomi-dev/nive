import { routes } from '@visomi-stack/web-backend-shared';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Router } from 'express';

import type { Authorization } from '../shared/authorization';
import { requireFull } from '../shared/identity';

import {
  combinedPasskeyContracts,
  firstPasskeyContracts,
  passkeysContracts,
  replacementContracts,
  vaultPasskeyContracts,
} from './contract';
import type { PasskeysController } from './controller';
import { passkeyRecoveryContracts } from './recovery-contract';

export function createPasskeyRouter(
  controller: PasskeysController,
  authenticated: Authorization['authenticated'],
): Router {
  const router = Router();
  const full = authenticated();
  const continuation: RequestHandler = (request, response, next) =>
    request.user?.level === 'passkey-recovery' ? next() : full(request, response, next);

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
      { contract: combinedPasskeyContracts.stepUpOptions, handler: controller.combinedAuthenticationOptions },
      { contract: combinedPasskeyContracts.stepUpVerify, handler: controller.authenticateCombined },
      {
        contract: replacementContracts.options,
        handler: controller.replacementOptions,
        beforeValidation: [continuation],
      },
      { contract: replacementContracts.verify, handler: controller.stageReplacement, beforeValidation: [continuation] },
      {
        contract: replacementContracts.commit,
        handler: controller.commitReplacement,
        beforeValidation: [continuation],
      },
      {
        contract: replacementContracts.cancel,
        handler: controller.cancelReplacement,
        beforeValidation: [continuation],
      },
    ],
    controller,
  );
  routes.register(
    router,
    [
      { contract: passkeyRecoveryContracts.request, handler: controller.recovery.requestRecovery },
      { contract: passkeyRecoveryContracts.verify, handler: controller.recovery.verifyRecovery },
      {
        contract: replacementContracts.checklist,
        handler: controller.recovery.replacementChecklist,
        beforeValidation: [continuation],
      },
    ],
    controller.recovery,
  );
  router.use('/passkeys', full);
  routes.register(
    router,
    [
      { contract: replacementContracts.start, handler: controller.startReplacement },
      { contract: replacementContracts.proof, handler: controller.proveReplacement },
      { contract: firstPasskeyContracts.start, handler: controller.startFirstPasskey },
      { contract: firstPasskeyContracts.options, handler: controller.firstPasskeyOptions },
      { contract: firstPasskeyContracts.verify, handler: controller.verifyFirstPasskey },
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
      { contract: vaultPasskeyContracts.authenticationOptions, handler: controller.vaultAuthenticationOptions },
      { contract: vaultPasskeyContracts.verify, handler: controller.verifyVaultPasskey },
      { contract: vaultPasskeyContracts.list, handler: controller.listVaultPasskeys },
      { contract: vaultPasskeyContracts.rename, handler: controller.renameVaultPasskey },
      { contract: vaultPasskeyContracts.revoke, handler: controller.revokeVaultPasskey },
    ],
    controller,
  );

  return router;
}
