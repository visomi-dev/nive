import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { EmailIdentity } from '../email/service';
import { Passkeys } from '../passkeys/service';
import { SessionHandoff } from '../sessions/handoff';
import { SessionResponses } from '../sessions/response';
import { requirePrincipal, resolveMailLocale, sessionView } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { SecurityNotifications } from '../shared/notifications';

import type {
  AuthenticatePasskeyInput,
  CombinedAuthenticationInput,
  CombinedAuthenticationOptionsInput,
  CombinedRegistrationInput,
  CombinedRegistrationOptionsInput,
  RegisterPasskeyInput,
  RegistrationOptionsInput,
  RenamePasskeyInput,
  RevokePasskeyInput,
} from './contract';

export class PasskeysController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly passkeys = inject(Passkeys);
  private readonly email = inject(EmailIdentity);
  private readonly notifications = inject(SecurityNotifications);
  private readonly handoff = inject(SessionHandoff);
  private readonly responses = inject(SessionResponses);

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

    response.json(result);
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

    response.json(result);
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
    this.requireVaultOrigin(request);

    if (this.config.singlePasskeySignup !== 'on' && !(this.config.singlePasskeySignup === 'preview' && body.preview)) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const options = await this.passkeys.registrationOptions(request.sessionID, request.user, body.email, 'combined');

    response.json(options);
  }

  async registerCombined(request: Request, response: Response, { body }: CombinedRegistrationInput) {
    this.requireVaultOrigin(request);
    const result = await this.passkeys
      .register(request.sessionID, body.challengeId, { ...body.response, clientExtensionResults: {} }, undefined, {
        user: request.user,
        origin: this.config.origin,
        purpose: 'combined',
      })
      .catch(async (error: unknown) => {
        if (body.resume && HttpError.is(error) && error.code === 'challenge_invalid') {
          const committed = await this.passkeys.hasCombinedRegistration(body.response.id);

          if (!committed) {
            throw new HttpError(400, 'registration_uncommitted');
          }
        }

        throw error;
      });

    await this.responses.establish(request, result);

    const verification = await this.email.emailStart(request.sessionID, result, resolveMailLocale(request));

    response.status(201).json({ ...sessionView(request), ...verification });
  }

  async combinedAuthenticationOptions(
    request: Request,
    response: Response,
    { body }: CombinedAuthenticationOptionsInput,
  ) {
    this.requireVaultOrigin(request);
    const intent = body.intent ? this.handoff.readStepUp(body.intent) : undefined;
    const constraint =
      body.credentialId || intent ? { credentialId: body.credentialId, subjectId: intent?.subjectId } : undefined;
    const options = await this.passkeys.authenticationOptions(request.sessionID, 'combined', constraint);

    response.json(options);
  }

  async authenticateCombined(request: Request, response: Response, { body }: CombinedAuthenticationInput) {
    this.requireVaultOrigin(request);
    const result = await this.passkeys.authenticate(
      request.sessionID,
      body.challengeId,
      { ...body.response, clientExtensionResults: {} },
      { origin: this.config.origin, purpose: 'combined' },
    );

    if (body.intent) {
      this.handoff.requireStepUp(body.intent, result);
    }

    if (request.user && request.user.id !== result.id) {
      throw new AuthHttpError(403, 'identity_mismatch');
    }

    await this.responses.establish(request, result);

    response.json(sessionView(request));
  }

  async listPasskeys(request: Request, response: Response) {
    const result = await this.passkeys.list(requirePrincipal(request));

    response.json({ credentials: result });
  }

  async vaultCredentialIds(request: Request, response: Response) {
    const credentialIds = await this.passkeys.vaultCredentialIds(requirePrincipal(request));

    response.json({ credentialIds });
  }

  async renamePasskey(request: Request, response: Response, input: RenamePasskeyInput) {
    await this.passkeys.rename(request.sessionID, requirePrincipal(request), input.params.id, input.body.label);

    response.status(204).end();
  }

  async revokePasskey(request: Request, response: Response, input: RevokePasskeyInput) {
    await this.passkeys.revoke(request.sessionID, requirePrincipal(request), input.params.id);

    response.status(204).end();
  }

  async vaultRegistrationOptions(request: Request, response: Response) {
    const result = await this.passkeys.registrationOptions(
      request.sessionID,
      requirePrincipal(request),
      undefined,
      'vault-unlock',
    );

    response.json(result);
  }

  async registerVaultPasskey(request: Request, response: Response, input: RegisterPasskeyInput) {
    await this.passkeys.register(request.sessionID, input.body.challengeId, input.body.response, input.body.label, {
      user: requirePrincipal(request),
      origin: this.config.origin,
      purpose: 'vault-unlock',
    });

    response.status(201).end();
  }

  async vaultAuthenticationOptions(request: Request, response: Response) {
    const result = await this.passkeys.vaultAuthenticationOptions(request.sessionID, requirePrincipal(request));

    response.json(result);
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

    response.json({ credentials });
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

  private requireVaultOrigin(request: Request) {
    if (request.get('origin') !== this.config.origin || request.get('host') !== new URL(this.config.origin).host) {
      throw new AuthHttpError(403, 'permission_denied');
    }
  }

  private origin(request: Request): string {
    const origin = request.get('origin');

    return [this.config.authOrigin, this.config.appOrigin].find((allowed) => allowed === origin) ?? this.config.origin;
  }
}
