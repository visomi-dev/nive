import { createHash, createHmac, randomBytes } from 'node:crypto';

import { DATABASE, DATABASE_POOL, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Pool } from 'pg';

import { AUTH_CONFIG, cookieScope, type AuthConfig } from '../shared/config';
import { requirePrincipal } from '../shared/http';
import { readPrincipal, type Principal } from '../shared/identity';

const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const issueBody = z.strictObject({ challenge: secret, target: z.string().optional() });
const exchangeBody = z.strictObject({ code: secret, verifier: secret });

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

export class SessionHandoff {
  private readonly pool = inject<Pool>(DATABASE_POOL);
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  async issueRequest(request: Request, response: Response) {
    const user = requirePrincipal(request);
    const body = issueBody.safeParse(request.body);

    if (!this.config.authOrigin || request.get('origin') !== this.config.authOrigin || user.level !== 'full') {
      throw new AuthHttpError(403, 'permission_denied');
    }

    if (!body.success) {
      throw new HttpError(400, 'request_invalid');
    }

    const target = body.data.target ?? this.config.origin;

    if (!this.destination(target)) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const handoffCode = await this.issue(request.sessionID, body.data.challenge, target);

    response.json({ handoffCode });
  }

  async exchangeRequest(request: Request, response: Response) {
    const body = exchangeBody.safeParse(request.body);

    const origin = request.get('origin');

    if (!this.config.authOrigin || !origin || !this.destination(origin)) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    if (!body.success) {
      throw new HttpError(400, 'request_invalid');
    }

    const { user, sourceSession } = await this.consume(body.data.code, body.data.verifier, origin);

    if (request.user && request.user.id !== user.id) {
      throw new AuthHttpError(403, 'identity_mismatch');
    }

    const { name, secret: signingKey } = cookieScope(this.config, origin);
    const signature = createHmac('sha256', signingKey).update(sourceSession).digest('base64').replace(/=+$/, '');

    response.cookie(name, `s:${sourceSession}.${signature}`, {
      httpOnly: true,
      secure: this.config.secure,
      sameSite: 'lax',
      path: '/',
      maxAge: this.config.sessionMaxAge,
    });
    response.json({ authenticated: true });
  }

  async issue(sourceSession: string, challenge: string, target = this.config.origin): Promise<string> {
    const code = randomBytes(32).toString('base64url');

    // The prefixed digest cannot be a Passport session ID. The session store's existing expiry cleanup reaps it.
    await this.pool.query(
      `WITH expired AS (DELETE FROM auth_sessions WHERE expire <= now() AND sid LIKE 'session-handoff:%')
       INSERT INTO auth_sessions (sid, sess, expire)
       VALUES ($1, $2::jsonb, now() + interval '60 seconds')`,
      [this.key(code, challenge, target), JSON.stringify({ sourceSession })],
    );

    return code;
  }

  async consume(
    code: string,
    verifier: string,
    target = this.config.origin,
  ): Promise<{ user: Principal; sourceSession: string }> {
    const result = await this.pool.query<{ principal: unknown; sid: string }>(
      `WITH handoff AS (
         DELETE FROM auth_sessions
         WHERE sid = $1 AND expire > now()
         RETURNING sess
       )
       SELECT source.sess->'passport'->'user' AS principal, source.sid
       FROM handoff
       JOIN auth_sessions AS source ON source.sid = handoff.sess->>'sourceSession'
       WHERE source.revoked_at IS NULL AND source.expire > now()`,
      [this.key(code, hash(verifier), target)],
    );
    const record = result.rows[0];
    const user = await readPrincipal(this.database, record?.principal);

    if (!record || !user || user.level !== 'full') {
      throw new AuthHttpError(401, 'authentication_required');
    }

    return { user, sourceSession: record.sid };
  }

  private destination(origin: string): boolean {
    return origin === this.config.origin || origin === this.config.appOrigin;
  }

  private key(code: string, challenge: string, target: string): string {
    return `session-handoff:${hash(JSON.stringify([target, challenge, code]))}`;
  }
}
