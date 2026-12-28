import { AuthHttpError } from '@visomi-stack/web-backend-shared';
import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { changeAuthorization } from '../change-proof/reference';
import { requireAnonymousSession, requirePrincipal, resolveMailLocale } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Google } from '../google/service';
import { SessionResponses } from '../sessions/response';
import { SecurityNotifications } from '../shared/notifications';
import { requireVaultOrigin } from '../shared/security';

import { GoogleAccountConfirmation } from './account';
import {
  googlePasskeyOptionsDto,
  type GoogleAccountBody,
  type CompleteGoogleInput,
  type StartGoogleInput,
  type UnlinkGoogleInput,
  type VerifyGoogleEmailInput,
} from './contract';

export class GoogleController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly account = inject(GoogleAccountConfirmation);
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
    const completed = await this.google.emailComplete(
      request.sessionID,
      input.body.flowId,
      input.body.code,
      request.user,
    );

    if (completed.pending) {
      response.status(202).json(completed.pending);
    } else {
      await this.responses.send(request, response, completed.user);
    }
  }

  async cancel(request: Request, response: Response, { body }: { body: GoogleAccountBody<'cancel'> }) {
    this.requireAccountOrigin(request);

    await this.account.cancel(request.sessionID, body.flowId);

    response.json({ cancelled: true });
  }

  async passwordStart(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passwordStart'> }) {
    this.requireAccountOrigin(request);
    const pending = await this.account.passwordStart(
      request.sessionID,
      body.flowId,
      body.password,
      resolveMailLocale(request),
    );

    response.status(202).json(pending);
  }

  async passwordVerify(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passwordVerify'> }) {
    this.requireAccountOrigin(request);
    const send = await this.account.passwordVerify(request.sessionID, body.flowId, body.factor, (tx, user) =>
      this.responses.stageRotation(tx, request, response, user),
    );

    send();
  }

  async passkeyStart(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passkeyStart'> }) {
    this.requireAccountOrigin(request);
    const launch = await this.account.passkeyStart(request.sessionID, body);

    response.json(launch);
  }

  async passkeyOptions(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passkeyOptions'> }) {
    requireVaultOrigin(request, this.config);
    const options = await this.account.passkeyOptions(request.sessionID, body);

    response.json(googlePasskeyOptionsDto.parse(options));
  }

  async passkeyAssert(request: Request, response: Response, { body }: { body: GoogleAccountBody<'passkeyAssert'> }) {
    requireVaultOrigin(request, this.config);
    const result = await this.account.passkeyAssert(request.sessionID, body);

    response.json(result);
  }

  async passkeyComplete(
    request: Request,
    response: Response,
    { body }: { body: GoogleAccountBody<'passkeyComplete'> },
  ) {
    this.requireAccountOrigin(request);
    const send = await this.account.passkeyComplete(request.sessionID, body, (tx, user) =>
      this.responses.stageRotation(tx, request, response, user),
    );

    send();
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

  private requireAccountOrigin(request: Request) {
    this.requireAuthOrigin(request);
    requireAnonymousSession(request);
  }

  private requireAuthOrigin(request: Request) {
    const origin = this.config.authOrigin ?? this.config.mainOrigin;

    if (origin && request.get('origin') !== origin) {
      throw new AuthHttpError(403, 'permission_denied');
    }
  }
}
