import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { requirePrincipal, resolveMailLocale } from '../shared/http';
import { Recovery } from '../recovery/service';
import { SessionResponses } from '../sessions/response';
import { SecurityNotifications } from '../shared/notifications';

import type {
  CompletePasswordInput,
  CompleteResetInput,
  RequestRecoveryInput,
  RequestResetInput,
  StagePasswordInput,
  VerifyRecoveryInput,
} from './contract';

export class RecoveryController {
  private readonly recovery = inject(Recovery);
  private readonly notifications = inject(SecurityNotifications);
  private readonly responses = inject(SessionResponses);

  async stagePassword(request: Request, response: Response, input: StagePasswordInput) {
    const pending = await this.recovery.password(
      request.sessionID,
      requirePrincipal(request),
      input.body.password,
      resolveMailLocale(request),
    );

    response.status(202).json(pending);
  }

  async completePassword(request: Request, response: Response, input: CompletePasswordInput) {
    const user = await this.recovery.passwordComplete(
      request.sessionID,
      requirePrincipal(request),
      input.body.flowId,
      input.body.password,
      input.body.factor,
    );
    const notificationSent = await this.notifications.notify(
      user.email,
      'password_recovered',
      resolveMailLocale(request),
    );

    await this.responses.send(request, response, user, { notificationSent });
  }

  async requestRecovery(request: Request, response: Response, input: RequestRecoveryInput) {
    const pending = await this.recovery.request(
      request.sessionID,
      input.body.email,
      resolveMailLocale(request),
      false,
      request.user,
    );

    response.status(202).json(pending);
  }

  async requestReset(request: Request, response: Response, input: RequestResetInput) {
    const pending = await this.recovery.request(
      request.sessionID,
      input.body.email,
      resolveMailLocale(request),
      true,
      request.user,
    );

    response.status(202).json(pending);
  }

  async verifyRecovery(request: Request, response: Response, input: VerifyRecoveryInput) {
    const recovered = await this.recovery.verify(request.sessionID, input.body.flowId, input.body.code, {
      factor: input.body.factor,
      current: request.user,
    });
    const user = recovered.user;
    const notificationSent = await this.notifications.notify(
      recovered.email,
      'recovery_authorized',
      resolveMailLocale(request),
    );

    await this.responses.send(request, response, user, { notificationSent });
  }

  async completeReset(request: Request, response: Response, input: CompleteResetInput) {
    const recovered = await this.recovery.verify(request.sessionID, input.body.flowId, input.body.code, {
      factor: input.body.factor,
      resetPassword: input.body.password,
      current: request.user,
    });
    const user = recovered.user;
    const notificationSent = await this.notifications.notify(
      recovered.email,
      'password_reset',
      resolveMailLocale(request),
    );

    if (request.user) {
      await this.responses.send(request, response, user, { notificationSent });
    } else {
      response.json({ passwordReset: true, notificationSent });
    }
  }
}
