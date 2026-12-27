import { inject } from '@visomi-stack/backend-shared';
import type { Request, Response } from 'express';

import { changeAuthorization } from '../change-proof/reference';
import { requirePrincipal, resolveMailLocale } from '../shared/http';
import { SessionResponses } from '../sessions/response';
import { Flows } from '../shared/flows';
import { SecurityNotifications } from '../shared/notifications';
import { Factors } from '../totp/service';

import type { ConfirmTotpInput, SetupTotpInput, RemoveTotpInput, RegenerateRecoveryCodesInput } from './contract';

export class TotpController {
  private readonly factors = inject(Factors);
  private readonly flows = inject(Flows);
  private readonly notifications = inject(SecurityNotifications);
  private readonly responses = inject(SessionResponses);

  async setupTotp(request: Request, response: Response, input: SetupTotpInput) {
    const setup = await this.factors.setup(
      request.sessionID,
      requirePrincipal(request),
      changeAuthorization(request, input.body.proof),
    );

    response.status(201).json(setup);
  }

  async confirmTotp(request: Request, response: Response, input: ConfirmTotpInput) {
    const user = requirePrincipal(request);
    const id = input.body.enrollmentId;

    await this.flows.limit('totp-confirm', id, 5);

    const confirmed = await this.factors.confirm(request.sessionID, user, id, input.body.code);
    const notificationSent = await this.notifications.notify(user.email, 'totp_enabled', resolveMailLocale(request));

    request.session.totpEnrolled = id;

    await this.responses.send(request, response, confirmed.user, {
      recoveryCodes: confirmed.codes,
      notificationSent,
    });
  }

  async removeTotp(request: Request, response: Response, input: RemoveTotpInput) {
    const user = requirePrincipal(request);
    const updated = await this.factors.remove(request.sessionID, user, changeAuthorization(request, input.body.proof));
    const notificationSent = await this.notifications.notify(user.email, 'totp_disabled', resolveMailLocale(request));

    await this.responses.send(request, response, updated, { notificationSent });
  }

  async regenerateRecoveryCodes(request: Request, response: Response, input: RegenerateRecoveryCodesInput) {
    const updated = await this.factors.regenerate(
      request.sessionID,
      requirePrincipal(request),
      changeAuthorization(request, input.body.proof),
    );

    await this.responses.send(request, response, updated.user, { recoveryCodes: updated.codes });
  }
}
