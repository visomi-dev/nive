import { createHash, randomBytes } from 'node:crypto';

import { DATABASE, DATABASE_POOL, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError } from '@visomi-stack/web-backend-shared';
import type { Pool } from 'pg';

import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { readPrincipal, type Principal } from '../shared/identity';

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

export class GoogleHandoff {
  private readonly pool = inject<Pool>(DATABASE_POOL);
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  async issue(sourceSession: string, principal: Principal, challenge: string): Promise<string> {
    const code = randomBytes(32).toString('base64url');

    // The prefixed digest cannot be a Passport session ID. The session store's existing expiry cleanup reaps it.
    await this.pool.query(
      `WITH expired AS (DELETE FROM auth_sessions WHERE expire <= now() AND sid LIKE 'google-handoff:%')
       INSERT INTO auth_sessions (sid, sess, expire)
       VALUES ($1, $2::jsonb, now() + interval '60 seconds')`,
      [this.key(code, challenge), JSON.stringify({ sourceSession, principal })],
    );

    return code;
  }

  async consume(code: string, verifier: string): Promise<Principal> {
    const result = await this.pool.query<{ principal: unknown }>(
      `DELETE FROM auth_sessions AS handoff USING auth_sessions AS source
       WHERE handoff.sid = $1 AND handoff.expire > now()
         AND source.sid = handoff.sess->>'sourceSession'
         AND source.revoked_at IS NULL AND source.expire > now()
       RETURNING handoff.sess->'principal' AS principal`,
      [this.key(code, hash(verifier))],
    );
    const user = await readPrincipal(this.database, result.rows[0]?.principal);

    if (!user) {
      throw new AuthHttpError(401, 'authentication_required');
    }

    return user;
  }

  private key(code: string, challenge: string): string {
    return `google-handoff:${hash(JSON.stringify([this.config.origin, challenge, code]))}`;
  }
}
