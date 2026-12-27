import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { EmailIdentity } from '../email/service';
import { SessionHandoff } from '../sessions/handoff';
import { SessionResponses } from '../sessions/response';
import { requirePrincipal, resolveMailLocale, sessionView } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { requireVaultOrigin } from '../shared/security';
import { SecurityNotifications } from '../shared/notifications';

import {
  registrationOptionsDto,
  replacementStartDto,
  replacementAssertionDto,
  replacementInventoryDto,
  type ReplacementBody,
  authenticationOptionsDto,
  vaultAuthenticationOptionsDto,
  credentialListDto,
  credentialIdsDto,
  type AuthenticatePasskeyInput,
  type CombinedAuthenticationInput,
  type CombinedAuthenticationOptionsInput,
  type CombinedRegistrationInput,
  type CombinedRegistrationOptionsInput,
  type RegisterPasskeyInput,
  type RegistrationOptionsInput,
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
  private readonly handoff = inject(SessionHandoff);
  private readonly responses = inject(SessionResponses);

  readonly recovery = inject(PasskeyRecoveryController);

  async registrationOptions(request: Request, response: Response, input: RegistrationOptionsInput) {
    if (request.user && Object.keys(input.body).length) {
      throw new HttpError(400, 'request_invalid');
    }

    const email = 'email' in input.body ? input.body.email : undefined;

    if (!request.user && this.config.singlePasskeySignup === 'on') {
      throw new HttpError(409, 'combined_signup_required');
    }

    if (!request.user && !email) {
      throw new HttpError(400, 'email_invalid');
    }

    const result = await this.passkeys.registrationOptions(request.sessionID, request.user, email);

    response.json(registrationOptionsDto.parse(result));
  }

  async registerPasskey(request: Request, response: Response, input: RegisterPasskeyInput) {
    const result = await this.passkeys.register(
      request.sessionID,
      input.body.challengeId,
      input.body.response,
      input.body.label,
      { user: request.user, origin: this.origin(request) },
    );

    await this.responses.establish(request, result);

    let verification = {};

    if (result.level === 'unverified' && result.email) {
      const result1 = await this.email.emailStart(request.sessionID, result, resolveMailLocale(request));

      verification = result1;
    }

    response.status(201).json({ ...sessionView(request), ...verification });
  }

  async authenticationOptions(request: Request, response: Response) {
    const result = await this.passkeys.authenticationOptions(request.sessionID);

    response.json(authenticationOptionsDto.parse(result));
  }

  async authenticatePasskey(request: Request, response: Response, input: AuthenticatePasskeyInput) {
    const result = await this.passkeys.authenticate(request.sessionID, input.body.challengeId, input.body.response, {
      enrollment: request.user?.grantId ? request.user : undefined,
      origin: this.origin(request),
    });

    if (request.user && request.user.id !== result.id) {
      throw new AuthHttpError(403, 'identity_mismatch');
    }

    const recovering = Boolean(request.user?.grantId);

    await this.responses.establish(request, result);

    if (recovering && result.level === 'full') {
      await this.notifications.notify(result.email, 'passkey_recovered', resolveMailLocale(request));
    }

    response.json(sessionView(request));
  }

  async combinedRegistrationOptions(request: Request, response: Response, { body }: CombinedRegistrationOptionsInput) {
    requireVaultOrigin(request, this.config);

    if (this.config.singlePasskeySignup !== 'on' && !(this.config.singlePasskeySignup === 'preview' && body.preview)) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const options = await this.passkeys.registrationOptions(request.sessionID, request.user, body.email, 'combined');

    response.json(registrationOptionsDto.parse(options));
  }

  async registerCombined(request: Request, response: Response, { body }: CombinedRegistrationInput) {
    requireVaultOrigin(request, this.config);
    const result = await this.passkeys.register(request.sessionID, body.challengeId, body.response, undefined, {
      user: request.user,
      origin: this.config.origin,
      purpose: 'combined',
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

    const subjectId = intent ? this.handoff.readStepUp(intent).subjectId : request.user?.id;
    const constraint = credentialId || intent ? { credentialId, intent, subjectId } : undefined;
    const options = await this.passkeys.authenticationOptions(request.sessionID, 'combined', constraint);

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
      origin: this.config.origin,
      purpose: 'combined',
      intent,
    });

    if (intent) {
      this.handoff.requireStepUp(intent, result);
    }

    if (request.user && request.user.id !== result.id) {
      throw new AuthHttpError(403, 'identity_mismatch');
    }

    await this.responses.establish(request, result, intent);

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
      'combined',
      body,
    );

    response.json(registrationOptionsDto.parse(options));
  }

  async verifyFirstPasskey(request: Request, response: Response, { body }: FirstPasskeyVerifyInput) {
    requireVaultOrigin(request, this.config);
    const result = await this.passkeys.register(request.sessionID, body.challengeId, body.response, undefined, {
      user: requirePrincipal(request),
      origin: this.config.origin,
      purpose: 'combined',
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
      body.challengeId,
      body.response,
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

  async listPasskeys(request: Request, response: Response) {
    const result = await this.passkeys.list(requirePrincipal(request));

    response.json(credentialListDto.parse({ credentials: result }));
  }

  async vaultCredentialIds(request: Request, response: Response) {
    const credentialIds = await this.passkeys.vaultCredentialIds(requirePrincipal(request));

    response.json(credentialIdsDto.parse({ credentialIds }));
  }

  async renamePasskey(request: Request, response: Response, input: RenamePasskeyInput) {
    await this.passkeys.rename(request.sessionID, requirePrincipal(request), input.params.id, input.body.label);

    response.status(204).end();
  }

  async revokePasskey(request: Request, response: Response, input: RevokePasskeyInput) {
    await this.passkeys.revoke(request.sessionID, requirePrincipal(request), input.params.id);

    response.status(204).end();
  }

  async vaultAuthenticationOptions(request: Request, response: Response) {
    const result = await this.passkeys.vaultAuthenticationOptions(request.sessionID, requirePrincipal(request));

    response.json(vaultAuthenticationOptionsDto.parse(result));
  }

  async verifyVaultPasskey(request: Request, response: Response, input: AuthenticatePasskeyInput) {
    await this.passkeys.verifyVaultAuthentication(
      request.sessionID,
      requirePrincipal(request),
      input.body.challengeId,
      input.body.response,
    );

    response.status(204).end();
  }

  async listVaultPasskeys(request: Request, response: Response) {
    const credentials = await this.passkeys.list(requirePrincipal(request), 'vault-unlock');

    response.json(credentialListDto.parse({ credentials }));
  }

  async renameVaultPasskey(request: Request, response: Response, input: RenamePasskeyInput) {
    await this.passkeys.rename(
      request.sessionID,
      requirePrincipal(request),
      input.params.id,
      input.body.label,
      'vault-unlock',
    );

    response.status(204).end();
  }

  async revokeVaultPasskey(request: Request, response: Response, input: RevokePasskeyInput) {
    await this.passkeys.revoke(request.sessionID, requirePrincipal(request), input.params.id, 'vault-unlock');

    response.status(204).end();
  }

  private origin(request: Request): string {
    const origin = request.get('origin');

    return [this.config.authOrigin, this.config.appOrigin].find((allowed) => allowed === origin) ?? this.config.origin;
  }
}
