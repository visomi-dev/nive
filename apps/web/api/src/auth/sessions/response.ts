import { randomBytes } from 'node:crypto';

import { authSchema, DATABASE, notificationSchema, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { Cookie, type SessionData } from 'express-session';

import { Recovery } from '../recovery/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { destroySession, saveSession, sessionView } from '../shared/http';
import { lockSession, type Principal, type Transaction } from '../shared/identity';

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
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly recovery = inject(Recovery);

  async stageRotation(tx: Transaction, request: Request, response: Response, user: Principal) {
    // The caller holds the source session lock as part of the link transaction.
    const apply = await this.rotate(tx, request, user, false);

    return () => {
      apply();
      response.json(sessionView(request));
    };
  }

  async establish(request: Request, user: Principal): Promise<void> {
    const previous = request.sessionID;

    if (request.user?.id === user.id) {
      const apply = await this.database.transaction(async (tx) => {
        await lockSession(tx, previous);

        return this.rotate(tx, request, user, true);
      });

      apply();
    } else {
      await this.logIn(request, user);
    }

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

      response.clearCookie(this.config.cookieName, {
        httpOnly: true,
        secure: this.config.secure,
        sameSite: 'lax',
        path: '/',
      });
      response.status(204).end();
    }
  }

  private async rotate(tx: Transaction, request: Request, user: Principal, preserveTotp: boolean) {
    const sid = randomBytes(24).toString('base64url');
    const { path, secure, httpOnly, sameSite } = request.session.cookie;
    const maxAge = user.level === 'passkey-recovery' ? this.config.freshMaxAge : this.config.sessionMaxAge;
    const cookie = Object.assign(new Cookie(), { path, secure, httpOnly, sameSite, maxAge });
    const data: SessionData = {
      cookie,
      csrf: randomBytes(32).toString('base64url'),
      passport: { user: serializePrincipal(user) },
    };

    if (preserveTotp && request.session.totpEnrolled) {
      data.totpEnrolled = request.session.totpEnrolled;
    }

    await tx.insert(sessions).values({ sid, sess: data, expire: new Date(Date.now() + maxAge) });

    if (request.user?.id === user.id) {
      const { pushSubscriptions } = notificationSchema;

      // Move the subscription before revocation so the trigger only deletes untransferred rows.
      await tx
        .update(pushSubscriptions)
        .set({ sessionId: sid })
        .where(and(eq(pushSubscriptions.sessionId, request.sessionID), eq(pushSubscriptions.userId, user.id)));
    }

    await tx
      .update(sessions)
      .set({ sess: {}, expire: new Date(0), revokedAt: new Date() })
      .where(eq(sessions.sid, request.sessionID));

    return () => {
      request.sessionID = sid;
      request.sessionStore.createSession(request, data);
      request.user = user;
    };
  }

  private async logIn(request: Request, user: Principal): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      request.logIn(user, (error) => (error ? reject(new HttpError(503, 'session_unavailable')) : resolve())),
    );

    request.session.csrf = randomBytes(32).toString('base64url');

    if (user.level === 'passkey-recovery') {
      request.session.cookie.maxAge = this.config.freshMaxAge;
    }

    await saveSession(request);
  }
}
