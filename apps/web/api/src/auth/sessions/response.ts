import { createHash, randomBytes } from 'node:crypto';

import { inject } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';

import { Recovery } from '../recovery/service';
import { AUTH_CONFIG, cookieScope, surfaceOrigin, type AuthConfig } from '../shared/config';
import { destroySession, saveSession, sessionView } from '../shared/http';
import type { Principal } from '../shared/identity';

export class SessionResponses {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly recovery = inject(Recovery);

  async establish(request: Request, user: Principal, intent?: string): Promise<void> {
    const previous = request.sessionID;
    const totpEnrolled = request.user?.id === user.id ? request.session.totpEnrolled : undefined;

    await new Promise<void>((resolve, reject) =>
      request.logIn(user, (error) => (error ? reject(new HttpError(503, 'session_unavailable')) : resolve())),
    );

    request.session.csrf = randomBytes(32).toString('base64url');

    if (user.level === 'passkey-recovery') {
      request.session.cookie.maxAge = this.config.freshMaxAge;
    }

    if (totpEnrolled) {
      request.session.totpEnrolled = totpEnrolled;
    }

    if (intent) {
      request.session.passkeyStepUp = createHash('sha256').update(intent).digest('base64url');
    }

    await saveSession(request);

    if (user.grantId || user.level === 'passkey-recovery') {
      await this.recovery.bindGrant(previous, request.sessionID, user);
    }
  }

  async send(
    request: Request,
    response: Response,
    user: Principal | null,
    extras: Record<string, unknown> = {},
  ): Promise<void> {
    if (user) {
      await this.establish(request, user);

      response.json({ ...sessionView(request), ...extras });
    } else {
      await destroySession(request);

      const { name } = cookieScope(this.config, surfaceOrigin(this.config, request.get('host')));

      response.clearCookie(name, {
        httpOnly: true,
        secure: this.config.secure,
        sameSite: 'lax',
        path: '/',
      });
      response.status(204).end();
    }
  }
}
