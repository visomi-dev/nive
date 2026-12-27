import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { changeAuthorization } from '../change-proof/reference';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { requirePrincipal, resolveMailLocale } from '../shared/http';
import { EmailIdentity } from '../email/service';
import { SessionResponses } from '../sessions/response';
import { Flows } from '../shared/flows';
import { SecurityNotifications } from '../shared/notifications';

import type {
  RequestEmailChangeInput,
  RequestVerificationInput,
  ResendChallengeInput,
  VerifyEmailChangeInput,
  VerifyEmailInput,
} from './contract';

export class EmailController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly email = inject(EmailIdentity);
  private readonly flows = inject(Flows);
  private readonly notifications = inject(SecurityNotifications);
  private readonly responses = inject(SessionResponses);

  async requestVerification(request: Request, response: Response, input: RequestVerificationInput) {
    const principal = requirePrincipal(request);
    const vault =
      request.get('origin') === this.config.origin && request.get('host') === new URL(this.config.origin).host;

    if (vault && principal.level === 'unverified' && principal.method === 'passkey' && !input.body.email) {
      const resumed = await this.email.resumeCombinedVerification(request.sessionID, principal);

      if (resumed) {
        response.status(202).json(resumed);

        return;
      }
    }

    const pending = await this.email.emailStart(
      request.sessionID,
      principal,
      resolveMailLocale(request),
      input.body.email,
    );

    response.status(202).json(pending);
  }

  async verifyEmail(request: Request, response: Response, input: VerifyEmailInput) {
    const verified = await this.email.emailComplete(
      request.sessionID,
      requirePrincipal(request),
      input.body.flowId,
      input.body.code,
    );

    await this.responses.send(request, response, verified.user);
  }

  async requestEmailChange(request: Request, response: Response, input: RequestEmailChangeInput) {
    const pending = await this.email.emailStart(
      request.sessionID,
      requirePrincipal(request),
      resolveMailLocale(request),
      input.body.email,
      changeAuthorization(request, input.body.proof),
    );

    response.status(202).json(pending);
  }

  async verifyEmailChange(request: Request, response: Response, input: VerifyEmailChangeInput) {
    const changed = await this.email.emailComplete(
      request.sessionID,
      requirePrincipal(request),
      input.body.flowId,
      input.body.code,
      true,
    );
    const notificationSent = await this.notifications.notify(
      changed.previousEmail,
      'email_changed',
      resolveMailLocale(request),
    );

    await this.responses.send(request, response, changed.user, { notificationSent });
  }

  async resendChallenge(request: Request, response: Response, input: ResendChallengeInput) {
    const pending = await this.flows.resend(request.sessionID, input.body.flowId, resolveMailLocale(request));

    response.status(202).json(pending);
  }
}
