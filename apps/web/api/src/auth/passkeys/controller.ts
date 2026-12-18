import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { EmailIdentity } from '../email/service';
import { Passkeys } from '../passkeys/service';
import { SessionResponses } from '../sessions/response';
import { requirePrincipal, resolveMailLocale, sessionView } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { SecurityNotifications } from '../shared/notifications';

import type {
  AuthenticatePasskeyInput,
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
  private readonly responses = inject(SessionResponses);

  async registrationOptions(request: Request, response: Response, input: RegistrationOptionsInput) {
    if (request.user && Object.keys(input.body).length) {
      throw new HttpError(400, 'request_invalid');
    }

    const email = 'email' in input.body ? input.body.email : undefined;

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
    const result = await this.passkeys.authenticate(
      request.sessionID,
      input.body.challengeId,
      input.body.response,
      request.user?.grantId ? request.user : undefined,
      this.origin(request),
    );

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

  private origin(request: Request): string {
    const origin = request.get('origin');

    return [this.config.authOrigin, this.config.appOrigin].find((allowed) => allowed === origin) ?? this.config.origin;
  }
}
