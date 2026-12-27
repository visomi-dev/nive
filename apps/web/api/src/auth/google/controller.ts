import { AuthHttpError } from '@visomi-stack/web-backend-shared';
import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { changeAuthorization } from '../change-proof/reference';
import { requirePrincipal, resolveMailLocale } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Google } from '../google/service';
import { SessionResponses } from '../sessions/response';
import { SecurityNotifications } from '../shared/notifications';

import type { CompleteGoogleInput, StartGoogleInput, UnlinkGoogleInput, VerifyGoogleEmailInput } from './contract';

export class GoogleController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly google = inject(Google);
  private readonly notifications = inject(SecurityNotifications);
  private readonly responses = inject(SessionResponses);

  async startGoogle(request: Request, response: Response, input: StartGoogleInput) {
    const intent = input.body.intent;

    this.requireAuthOrigin(request);

    const pending = await this.google.start(
      request.sessionID,
      intent,
      request.user,
      input.body.requireEmail,
      changeAuthorization(request, input.body.proof),
    );

    response.status(201).json(pending);
  }

  async completeGoogle(request: Request, response: Response, input: CompleteGoogleInput) {
    this.requireAuthOrigin(request);
    const completed = await this.google.complete(
      request.sessionID,
      input.body.flowId,
      input.body.idToken,
      resolveMailLocale(request),
      request.user,
    );

    if (completed.pending) {
      response.status(202).json(completed.pending);
    } else {
      await this.responses.send(request, response, completed.user);
    }
  }

  async verifyGoogleEmail(request: Request, response: Response, input: VerifyGoogleEmailInput) {
    this.requireAuthOrigin(request);
    const user = await this.google.emailComplete(request.sessionID, input.body.flowId, input.body.code, request.user);

    await this.responses.send(request, response, user);
  }

  async unlinkGoogle(request: Request, response: Response, input: UnlinkGoogleInput) {
    const user = requirePrincipal(request);
    const updated = await this.google.unlink(
      request.sessionID,
      user,
      input.params.id,
      changeAuthorization(request, input.body.proof),
    );
    const notificationSent = await this.notifications.notify(user.email, 'google_unlinked', resolveMailLocale(request));

    await this.responses.send(request, response, updated, { notificationSent });
  }

  private requireAuthOrigin(request: Request) {
    const origin = this.config.authOrigin ?? this.config.mainOrigin;

    if (origin && request.get('origin') !== origin) {
      throw new AuthHttpError(403, 'permission_denied');
    }
  }
}
