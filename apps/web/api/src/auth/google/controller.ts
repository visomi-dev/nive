import { AuthHttpError } from '@visomi-stack/web-backend-shared';
import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import type { Principal } from '../shared/identity';
import { requirePrincipal, resolveMailLocale } from '../shared/http';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Google } from '../google/service';
import { SessionResponses } from '../sessions/response';
import { SecurityNotifications } from '../shared/notifications';

import { GoogleHandoff } from './handoff';
import type {
  CompleteGoogleInput,
  ExchangeHandoffInput,
  StartGoogleInput,
  UnlinkGoogleInput,
  VerifyGoogleEmailInput,
} from './contract';

export class GoogleController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly handoff = inject(GoogleHandoff);
  private readonly google = inject(Google);
  private readonly notifications = inject(SecurityNotifications);
  private readonly responses = inject(SessionResponses);

  async startGoogle(request: Request, response: Response, input: StartGoogleInput) {
    const intent = input.body.intent;

    if (this.config.mainOrigin && (intent !== 'login' || request.get('origin') !== this.config.mainOrigin)) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const pending = await this.google.start(request.sessionID, intent, request.user, input.body.requireEmail);

    response.status(201).json(pending);
  }

  async completeGoogle(request: Request, response: Response, input: CompleteGoogleInput) {
    const challenge = this.handoffChallenge(request, input.body.handoffChallenge);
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
      await this.send(request, response, completed.user, challenge);
    }
  }

  async verifyGoogleEmail(request: Request, response: Response, input: VerifyGoogleEmailInput) {
    const challenge = this.handoffChallenge(request, input.body.handoffChallenge);
    const user = await this.google.emailComplete(request.sessionID, input.body.flowId, input.body.code, request.user);

    await this.send(request, response, user, challenge);
  }

  async exchangeHandoff(request: Request, response: Response, input: ExchangeHandoffInput) {
    if (!this.config.mainOrigin || request.get('origin') !== this.config.origin) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const user = await this.handoff.consume(input.body.code, input.body.verifier);

    await this.responses.send(request, response, user);
  }

  async unlinkGoogle(request: Request, response: Response, input: UnlinkGoogleInput) {
    const user = requirePrincipal(request);
    const updated = await this.google.unlink(request.sessionID, user, input.params.id);
    const notificationSent = await this.notifications.notify(user.email, 'google_unlinked', resolveMailLocale(request));

    await this.responses.send(request, response, updated, { notificationSent });
  }

  private handoffChallenge(request: Request, challenge: string | undefined): string | undefined {
    if (!this.config.mainOrigin) {
      return undefined;
    }

    if (!challenge || request.get('origin') !== this.config.mainOrigin) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    return challenge;
  }

  private async send(request: Request, response: Response, user: Principal, challenge?: string) {
    if (challenge) {
      // Keep the source session anonymous. It exists only to bind and expire this exchange.
      const handoffCode = await this.handoff.issue(request.sessionID, user, challenge);

      response.json({ handoffCode });

      return;
    }

    await this.responses.send(request, response, user);
  }
}
