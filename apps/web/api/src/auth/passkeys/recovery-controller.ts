import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { productAware } from '../../db/vault-product';
import { SessionResponses } from '../sessions/response';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { destroySession, requireAnonymousSession, requirePrincipal, resolveMailLocale } from '../shared/http';
import { SecurityNotifications } from '../shared/notifications';
import { requireVaultOrigin } from '../shared/security';

import { replacementInventoryDto, type ReplacementBody } from './contract';
import { PasskeyRecovery } from './recovery';
import { recoveredPasskeyDto, resumedPasskeyDto, type PasskeyRecoveryBody } from './recovery-contract';
import { PasskeyReplacement } from './replacement';

export class PasskeyRecoveryController {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly recovery = inject(PasskeyRecovery);
  private readonly replacement = inject(PasskeyReplacement);
  private readonly responses = inject(SessionResponses);
  private readonly notifications = inject(SecurityNotifications);

  async resume(request: Request, response: Response) {
    requireVaultOrigin(request, this.config);

    // The rotated CSRF token is what the browser is trying to recover. Require a
    // non-simple same-origin request and derive the operation only from the cookie.
    if (request.get('x-passkey-recovery') !== 'resume') {
      throw new AuthHttpError(403, 'csrf_invalid');
    }

    const user = request.user;

    if (user?.level !== 'passkey-recovery') {
      if (request.session.passport?.user?.level === 'passkey-recovery') {
        // Retire the stale SID without clearing a newer cookie set by another tab.
        await destroySession(request);
      }

      response.status(204).end();

      return;
    }

    const operationId = user.methodId!;
    const operation = await this.replacement.resume(request.sessionID, user, operationId);

    response.json(resumedPasskeyDto.parse({ ...operation, operationId, csrfToken: request.session.csrf }));
  }

  async requestRecovery(request: Request, response: Response, { body }: PasskeyRecoveryBody<'request'>) {
    requireVaultOrigin(request, this.config);
    requireAnonymousSession(request);
    const result = await this.recovery.request(request.sessionID, body.email, resolveMailLocale(request));

    response.status(202).json(result);
  }

  async verifyRecovery(request: Request, response: Response, { body }: PasskeyRecoveryBody<'verify'>) {
    requireVaultOrigin(request, this.config);
    requireAnonymousSession(request);
    const { user, operation } = await this.recovery.verify(request.sessionID, body.flowId, body.code, body.factor);

    try {
      await this.responses.establish(request, user);
    } finally {
      await this.notifications.notify(user.email, 'recovery_authorized', resolveMailLocale(request));
    }

    response.json(
      recoveredPasskeyDto.parse({
        csrfToken: request.session.csrf,
        operationId: operation.id,
        expiresAt: operation.expiresAt.toISOString(),
      }),
    );
  }

  async replacementChecklist(request: Request, response: Response, { body }: ReplacementBody<'checklist'>) {
    requireVaultOrigin(request, this.config);
    const result = await this.replacement.checklist(
      request.sessionID,
      requirePrincipal(request),
      body.operationId,
      productAware(request),
    );

    response.json(replacementInventoryDto.parse(result));
  }
}
