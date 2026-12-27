import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { changeAuthorization } from '../change-proof/reference';
import { EmailIdentity } from '../email/service';
import { Passwords } from '../password/service';
import { SessionResponses } from '../sessions/response';
import { requirePrincipal, resolveMailLocale, sessionView } from '../shared/http';
import { SecurityNotifications } from '../shared/notifications';

import type {
  AddPasswordInput,
  ChangePasswordInput,
  CompleteReauthenticationInput,
  RemovePasswordInput,
  SignInInput,
  SignUpInput,
  StartReauthenticationInput,
  VerifySignInInput,
} from './contract';

export class PasswordController {
  private readonly password = inject(Passwords);
  private readonly email = inject(EmailIdentity);
  private readonly notifications = inject(SecurityNotifications);
  private readonly responses = inject(SessionResponses);

  async signUp(request: Request, response: Response, input: SignUpInput) {
    const user = await this.password.signup(request.sessionID, input.body.email, input.body.password);

    await this.responses.establish(request, user);

    const verification = await this.email.emailStart(request.sessionID, user, resolveMailLocale(request));

    response.status(201).json({ ...sessionView(request), ...verification });
  }

  async signIn(request: Request, response: Response, input: SignInInput) {
    const pending = await this.password.signIn(
      request.sessionID,
      input.body.email,
      input.body.password,
      resolveMailLocale(request),
    );

    response.status(202).json(pending);
  }

  async verifySignIn(request: Request, response: Response, input: VerifySignInInput) {
    const user = await this.password.loginComplete(request.sessionID, input.body.flowId, input.body.factor);

    await this.responses.send(request, response, user);
  }

  async startReauthentication(request: Request, response: Response, input: StartReauthenticationInput) {
    const pending = await this.password.reauthStart(
      request.sessionID,
      requirePrincipal(request),
      input.body.password,
      resolveMailLocale(request),
    );

    response.status(202).json(pending);
  }

  async completeReauthentication(request: Request, response: Response, input: CompleteReauthenticationInput) {
    const user = await this.password.reauthComplete(
      request.sessionID,
      requirePrincipal(request),
      input.body.flowId,
      input.body.factor,
    );

    await this.responses.send(request, response, user);
  }

  async addPassword(request: Request, response: Response, input: AddPasswordInput) {
    const user = requirePrincipal(request);
    const updated = await this.password.passwordChange(
      request.sessionID,
      user,
      input.body.password,
      true,
      changeAuthorization(request, input.body.proof),
    );
    const notificationSent = await this.notifications.notify(
      user.email,
      'password_changed',
      resolveMailLocale(request),
    );

    await this.responses.send(request, response, updated, { notificationSent });
  }

  async changePassword(request: Request, response: Response, input: ChangePasswordInput) {
    const user = requirePrincipal(request);
    const updated = await this.password.passwordChange(
      request.sessionID,
      user,
      input.body.password,
      false,
      changeAuthorization(request, input.body.proof),
    );
    const notificationSent = await this.notifications.notify(
      user.email,
      'password_changed',
      resolveMailLocale(request),
    );

    await this.responses.send(request, response, updated, { notificationSent });
  }

  async removePassword(request: Request, response: Response, input: RemovePasswordInput) {
    const user = requirePrincipal(request);
    const updated = await this.password.passwordChange(
      request.sessionID,
      user,
      null,
      false,
      changeAuthorization(request, input.body.proof),
    );
    const notificationSent = await this.notifications.notify(
      user.email,
      'password_changed',
      resolveMailLocale(request),
    );

    await this.responses.send(request, response, updated, { notificationSent });
  }
}
