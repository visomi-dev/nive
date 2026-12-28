import { createHash, randomBytes } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { eq } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { Cookie, type SessionData } from 'express-session';

import { Recovery } from '../recovery/service';
import { AUTH_CONFIG, cookieScope, surfaceOrigin, type AuthConfig } from '../shared/config';
import { destroySession, saveSession, sessionView } from '../shared/http';
import type { Principal, Transaction } from '../shared/identity';

const { sessions } = authSchema;

export function serializePrincipal(user: Express.User): Express.User {
  return {
    id: user.id,
    method: user.method,
    methodId: user.methodId,
    credentialId: user.credentialId,
    authenticatedAt: user.authenticatedAt,
    version: user.version,
    level: user.level,
    secondFactor: user.secondFactor,
    grantId: user.grantId,
  };
}

export class SessionResponses {
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly recovery = inject(Recovery);

  async stageRotation(tx: Transaction, request: Request, response: Response, user: Principal) {
    const sid = randomBytes(24).toString('base64url');
    const { path, secure, httpOnly, sameSite } = request.session.cookie;
    const cookie = Object.assign(new Cookie(), {
      path,
      secure,
      httpOnly,
      sameSite,
      maxAge: this.config.sessionMaxAge,
    });
    const data: SessionData = {
      cookie,
      csrf: randomBytes(32).toString('base64url'),
      passport: { user: serializePrincipal(user) },
    };

    // The caller holds the source session lock. Keep its revocation and the new session in the link transaction.
    await tx
      .update(sessions)
      .set({ sess: {}, expire: new Date(0), revokedAt: new Date() })
      .where(eq(sessions.sid, request.sessionID));

    await tx.insert(sessions).values({ sid, sess: data, expire: new Date(Date.now() + this.config.sessionMaxAge) });

    return () => {
      request.sessionID = sid;
      request.sessionStore.createSession(request, data);
      request.user = user;
      response.json(sessionView(request));
    };
  }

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
