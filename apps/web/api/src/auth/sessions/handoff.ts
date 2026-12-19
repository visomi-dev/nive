import { createHash, randomBytes } from 'node:crypto';

import { DATABASE, DATABASE_POOL, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import type { Pool } from 'pg';

import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { requirePrincipal, sessionView } from '../shared/http';
import { readPrincipal, type Principal } from '../shared/identity';

import { SessionResponses } from './response';

const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const issueBody = z.strictObject({ challenge: secret });
const exchangeBody = z.strictObject({ code: secret, verifier: secret });

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

export class SessionHandoff {
  private readonly pool = inject<Pool>(DATABASE_POOL);
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly responses = inject(SessionResponses);

  async issueRequest(request: Request, response: Response) {
    const user = requirePrincipal(request);
    const body = issueBody.safeParse(request.body);

    if (!this.config.authOrigin || request.get('origin') !== this.config.authOrigin || user.level === 'unverified') {
      throw new AuthHttpError(403, 'permission_denied');
    }

    if (!body.success) {
      throw new HttpError(400, 'request_invalid');
    }

    const handoffCode = await this.issue(request.sessionID, user, body.data.challenge);

    response.json({ handoffCode });
  }

  async exchangeRequest(request: Request, response: Response) {
    const body = exchangeBody.safeParse(request.body);

    if (!this.config.authOrigin || request.get('origin') !== this.config.origin) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    if (!body.success) {
      throw new HttpError(400, 'request_invalid');
    }

    const { user, sourceSession } = await this.consume(body.data.code, body.data.verifier);

    if (request.user && request.user.id !== user.id) {
      throw new AuthHttpError(403, 'identity_mismatch');
    }

    await this.responses.establish(request, user, sourceSession);

    response.json(sessionView(request));
  }

  async issue(sourceSession: string, principal: Principal, challenge: string): Promise<string> {
    const code = randomBytes(32).toString('base64url');

    // The prefixed digest cannot be a Passport session ID. The session store's existing expiry cleanup reaps it.
    await this.pool.query(
      `WITH expired AS (DELETE FROM auth_sessions WHERE expire <= now() AND sid LIKE 'session-handoff:%')
       INSERT INTO auth_sessions (sid, sess, expire)
       VALUES ($1, $2::jsonb, now() + interval '60 seconds')`,
      [this.key(code, challenge), JSON.stringify({ sourceSession, principal })],
    );

    return code;
  }

  async consume(code: string, verifier: string): Promise<{ user: Principal; sourceSession: string }> {
    const result = await this.pool.query<{ principal: unknown; sid: string }>(
      `WITH handoff AS (
         DELETE FROM auth_sessions
         WHERE sid = $1 AND expire > now()
         RETURNING sess
       )
       UPDATE auth_sessions AS source
       SET revoked_at = now(), sess = '{}'::jsonb, expire = to_timestamp(0)
       FROM handoff
       WHERE source.sid = handoff.sess->>'sourceSession'
         AND source.revoked_at IS NULL AND source.expire > now()
       RETURNING handoff.sess->'principal' AS principal, source.sid`,
      [this.key(code, hash(verifier))],
    );
    const record = result.rows[0];
    const user = await readPrincipal(this.database, record?.principal);

    if (!record || !user) {
      throw new AuthHttpError(401, 'authentication_required');
    }

    return { user, sourceSession: record.sid };
  }

  private key(code: string, challenge: string): string {
    return `session-handoff:${hash(JSON.stringify([this.config.origin, challenge, code]))}`;
  }
}
