import { routes } from '@visomi-stack/web-backend-shared';
import type { RequestHandler } from 'express';
import { Router } from 'express';

import type { Authorization } from '../shared/authorization';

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
  routes.register(
    router,
    [
      { contract: replacementContracts.start, handler: controller.startReplacement, beforeValidation: [full] },
      { contract: replacementContracts.proof, handler: controller.proveReplacement, beforeValidation: [full] },
      { contract: firstPasskeyContracts.start, handler: controller.startFirstPasskey, beforeValidation: [full] },
      { contract: firstPasskeyContracts.options, handler: controller.firstPasskeyOptions, beforeValidation: [full] },
      { contract: firstPasskeyContracts.verify, handler: controller.verifyFirstPasskey, beforeValidation: [full] },
      {
        contract: passkeysContracts.vaultCredentialIds,
        handler: controller.vaultCredentialIds,
        beforeValidation: [full],
      },
    ],
    controller,
  );

  return router;
}

export function createVaultPasskeyRouter(
  controller: PasskeysController,
  authenticated: Authorization['authenticated'],
): Router {
  const router = Router();

  router.use(authenticated(({ principal }) => principal.method !== 'local-agent'));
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
