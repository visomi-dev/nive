import { createHmac, randomBytes } from 'node:crypto';

import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { requireFull, type Principal } from '../shared/identity';
import { matches } from '../shared/secrets';
import { requireVaultOrigin } from '../shared/security';

const claimsSchema = z.strictObject({
  subjectId: z.uuid(),
  version: z.number().int(),
  expires: z.number(),
  nonce: z.string().regex(/^[\w-]{43}$/),
});

export class PasskeyStepUp {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  async start(request: Request, response: Response): Promise<void> {
    requireVaultOrigin(request, this.config);

    const user = requireFull(request.user);
    const { credentials } = authSchema;
    const [key] = await this.database
      .select({ id: credentials.id })
      .from(credentials)
      .where(
        and(
          eq(credentials.userId, user.id),
          eq(credentials.rpId, this.config.vaultRpId),
          isNull(credentials.revokedAt),
        ),
      )
      .limit(1);

    if (!key) {
      response.json({});

      return;
    }

    const claims = Buffer.from(
      JSON.stringify({
        subjectId: user.id,
        version: user.version,
        expires: Date.now() + this.config.challengeMaxAge,
        nonce: randomBytes(32).toString('base64url'),
      }),
    ).toString('base64url');

    response.json({ intent: `${claims}.${this.signature(request.sessionID, claims)}` });
  }

  read(sid: string, token: string) {
    const [encoded, signature, extra] = token.split('.');

    if (encoded && signature && !extra && matches(signature, this.signature(sid, encoded))) {
      const claims = claimsSchema.safeParse(JSON.parse(Buffer.from(encoded, 'base64url').toString()));

      if (claims.success && claims.data.expires > Date.now()) {
        return claims.data;
      }
    }

    throw new HttpError(400, 'challenge_invalid');
  }

  require(sid: string, token: string, user: Principal): void {
    const claims = this.read(sid, token);

    if (claims.subjectId !== user.id || claims.version !== user.version) {
      throw new AuthHttpError(403, 'identity_mismatch');
    }
  }

  private signature(sid: string, encoded: string): string {
    return createHmac('sha256', this.config.secret).update(`combined-step-up:v2:${sid}:${encoded}`).digest('base64url');
  }
}
