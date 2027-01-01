import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { productAware } from '../../db/vault-product';
import { changeAuthorization } from '../change-proof/reference';
import { EmailIdentity } from '../email/service';
import { SessionResponses } from '../sessions/response';
import { requirePrincipal, resolveMailLocale, sessionView } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { requireVaultOrigin } from '../shared/security';
import { SecurityNotifications } from '../shared/notifications';

import { PasskeyStepUp } from './step-up';
import {
  registrationOptionsDto,
  replacementStartDto,
  replacementAssertionDto,
  replacementInventoryDto,
  type ReplacementBody,
  authenticationOptionsDto,
  credentialListDto,
  credentialIdsDto,
  type VaultPasskeyVerifyInput,
  type CombinedAuthenticationInput,
  type CombinedAuthenticationOptionsInput,
  type CombinedRegistrationInput,
  type CombinedRegistrationOptionsInput,
  type RenamePasskeyInput,
  type RevokePasskeyInput,
  type StepUpOptionsInput,
  type StepUpVerifyInput,
  type FirstPasskeyOptionsInput,
  type FirstPasskeyVerifyInput,
} from './contract';
import { FirstPasskeyProof } from './first-proof';
import { Passkeys } from './service';
import { PasskeyRecoveryController } from './recovery-controller';
import { PasskeyReplacement } from './replacement';

export class PasskeysController {
  private readonly replacement = inject(PasskeyReplacement);
  private readonly firstProof = inject(FirstPasskeyProof);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly passkeys = inject(Passkeys);
  private readonly email = inject(EmailIdentity);
  private readonly notifications = inject(SecurityNotifications);
  private readonly stepUp = inject(PasskeyStepUp);
  private readonly responses = inject(SessionResponses);

  readonly recovery = inject(PasskeyRecoveryController);

  async combinedRegistrationOptions(request: Request, response: Response, { body }: CombinedRegistrationOptionsInput) {
    requireVaultOrigin(request, this.config);

    const options = await this.passkeys.registrationOptions(request.sessionID, request.user, body.email);

    response.json(registrationOptionsDto.parse(options));
  }

  async registerCombined(request: Request, response: Response, { body }: CombinedRegistrationInput) {
    requireVaultOrigin(request, this.config);
    const result = await this.passkeys.register(request.sessionID, body.challengeId, body.response, {
      user: request.user,
    });

    await this.responses.establish(request, result);

    const verification = await this.email.emailStart(request.sessionID, result, resolveMailLocale(request));

    response.status(201).json({ ...sessionView(request), ...verification });
  }

  async combinedAuthenticationOptions(
    request: Request,
    response: Response,
    { body }: CombinedAuthenticationOptionsInput | StepUpOptionsInput,
  ) {
    requireVaultOrigin(request, this.config);
    const intent = 'intent' in body ? body.intent : undefined;
    const credentialId = 'credentialId' in body ? body.credentialId : undefined;

    if (credentialId && !request.user) {
      throw new HttpError(400, 'request_invalid');
    }

    const subjectId = intent ? this.stepUp.read(request.sessionID, intent).subjectId : request.user?.id;
    const constraint = credentialId || intent ? { credentialId, intent, subjectId } : undefined;
    const options = await this.passkeys.authenticationOptions(request.sessionID, constraint);

    response.json(authenticationOptionsDto.parse(options));
  }

  async authenticateCombined(
    request: Request,
    response: Response,
    { body }: CombinedAuthenticationInput | StepUpVerifyInput,
  ) {
    requireVaultOrigin(request, this.config);
    const intent = 'intent' in body ? body.intent : undefined;
    const result = await this.passkeys.authenticate(request.sessionID, body.challengeId, body.response, {
      intent,
    });

    if (intent) {
      this.stepUp.require(request.sessionID, intent, result);
    }

    if (request.user && request.user.id !== result.id) {
      throw new AuthHttpError(403, 'identity_mismatch');
    }

    await this.responses.establish(request, result);

    response.json(sessionView(request));
  }

  async startFirstPasskey(request: Request, response: Response) {
    requireVaultOrigin(request, this.config);
    const result = await this.firstProof.start(
      request.sessionID,
      requirePrincipal(request),
      resolveMailLocale(request),
    );

    response.json(result);
  }

  async firstPasskeyOptions(request: Request, response: Response, { body }: FirstPasskeyOptionsInput) {
    requireVaultOrigin(request, this.config);
    const options = await this.passkeys.registrationOptions(
      request.sessionID,
      requirePrincipal(request),
      undefined,
      body,
    );

    response.json(registrationOptionsDto.parse(options));
  }

  async verifyFirstPasskey(request: Request, response: Response, { body }: FirstPasskeyVerifyInput) {
    requireVaultOrigin(request, this.config);
    const result = await this.passkeys.register(request.sessionID, body.challengeId, body.response, {
      user: requirePrincipal(request),
      first: true,
    });

    await this.responses.establish(request, result);

    response.status(201).json(sessionView(request));
  }

  async startReplacement(request: Request, response: Response, { body }: ReplacementBody<'start'>) {
    requireVaultOrigin(request, this.config);
    const result = await this.replacement.start(
      request.sessionID,
      requirePrincipal(request),
      body.proof,
      resolveMailLocale(request),
      request.session.totpEnrolled,
    );

    response.json(replacementStartDto.parse(result));
  }

  async proveReplacement(request: Request, response: Response, { body }: ReplacementBody<'proof'>) {
    requireVaultOrigin(request, this.config);
    const result = await this.replacement.prove(
      request.sessionID,
      requirePrincipal(request),
      body.operationId,
      body.proof,
      productAware(request),
    );

    response.json(replacementInventoryDto.parse(result));
  }

  async replacementOptions(request: Request, response: Response, { body }: ReplacementBody<'options'>) {
    requireVaultOrigin(request, this.config);
    const result = await this.replacement.registrationOptions(
      request.sessionID,
      requirePrincipal(request),
      body.operationId,
      body.pinScopes,
      productAware(request),
    );

    response.json(registrationOptionsDto.parse(result));
  }

  async stageReplacement(request: Request, response: Response, { body }: ReplacementBody<'verify'>) {
    requireVaultOrigin(request, this.config);
    const result = await this.replacement.register(
      request.sessionID,
      requirePrincipal(request),
      body.operationId,
      body.challengeId,
      body.response,
    );

    response.json(replacementAssertionDto.parse(result));
  }

  async commitReplacement(request: Request, response: Response, { body }: ReplacementBody<'commit'>) {
    requireVaultOrigin(request, this.config);
    const result = await this.replacement.commit(
      request.sessionID,
      requirePrincipal(request),
      body.operationId,
      { challengeId: body.challengeId, response: body.response },
      productAware(request),
    );

    try {
      await this.responses.establish(request, result);
    } finally {
      await this.notifications.notify(result.email, 'passkey_replaced', resolveMailLocale(request));
    }

    response.json(sessionView(request));
  }

  async cancelReplacement(request: Request, response: Response, { body }: ReplacementBody<'cancel'>) {
    requireVaultOrigin(request, this.config);

    const user = requirePrincipal(request);

    await this.replacement.cancel(request.sessionID, user, body.operationId);

    if (user.level === 'passkey-recovery') {
      await this.responses.send(request, response, null);

      return;
    }

    response.status(204).end();
  }

  async vaultCredentialIds(request: Request, response: Response) {
    const credentialIds = await this.passkeys.vaultCredentialIds(requirePrincipal(request));

    response.json(credentialIdsDto.parse({ credentialIds }));
  }

  async vaultAuthenticationOptions(request: Request, response: Response) {
    requireVaultOrigin(request, this.config);
    const result = await this.passkeys.vaultAuthenticationOptions(request.sessionID, requirePrincipal(request));

    response.json(authenticationOptionsDto.parse(result));
  }

  async verifyVaultPasskey(request: Request, response: Response, input: VaultPasskeyVerifyInput) {
    requireVaultOrigin(request, this.config);

    await this.passkeys.verifyVaultAuthentication(
      request.sessionID,
      requirePrincipal(request),
      input.body.challengeId,
      input.body.response,
    );

    response.status(204).end();
  }

  async listVaultPasskeys(request: Request, response: Response) {
    const credentials = await this.passkeys.list(requirePrincipal(request));

    response.json(credentialListDto.parse({ credentials }));
  }

  async renameVaultPasskey(request: Request, response: Response, input: RenamePasskeyInput) {
    await this.passkeys.rename(request.sessionID, requirePrincipal(request), input.params.id, input.body.label);

    response.status(204).end();
  }

  async revokeVaultPasskey(request: Request, response: Response, input: RevokePasskeyInput) {
    await this.passkeys.revoke(
      request.sessionID,
      requirePrincipal(request),
      input.params.id,
      changeAuthorization(request, input.body.proof),
      productAware(request),
    );

    response.status(204).end();
  }
}
