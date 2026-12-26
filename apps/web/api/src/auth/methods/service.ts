import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';

import { requireFull } from '../shared/identity';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Factors, establishedReplacementFactor } from '../totp/service';

const { users, federatedIdentities, credentials } = authSchema;

export class Methods {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  readonly factors = inject(Factors);

  async hasCombinedPasskeys(): Promise<boolean> {
    const [key] = await this.database
      .select({ id: credentials.id })
      .from(credentials)
      .where(and(eq(credentials.purpose, 'combined'), isNull(credentials.revokedAt)))
      .limit(1);

    return Boolean(key);
  }

  async overview(current: Express.User, sid: string, sessionFactor?: string) {
    requireFull(current);
    const [user] = await this.database.select().from(users).where(eq(users.id, current.id));
    const providers = await this.database
      .select({ id: federatedIdentities.id })
      .from(federatedIdentities)
      .where(and(eq(federatedIdentities.userId, current.id), isNull(federatedIdentities.revokedAt)));
    const keys = await this.database
      .select({ id: credentials.id, label: credentials.label, purpose: credentials.purpose })
      .from(credentials)
      .where(
        and(
          eq(credentials.userId, current.id),
          inArray(credentials.purpose, ['sign-in', 'combined']),
          isNull(credentials.revokedAt),
          isNull(credentials.pendingGrantId),
        ),
      );
    const totp = await this.factors.active(this.database, current.id);
    const established = establishedReplacementFactor(totp, sid, sessionFactor);

    return {
      password: Boolean(user.passwordHash),
      google: providers,
      passkeys: keys.map(({ id, label, purpose }) => ({
        id,
        label,
        ...(purpose === 'combined' && { combined: true }),
      })),
      totp: Boolean(totp),
      replacementProofs: {
        totp: established && Boolean(this.config.totpKey),
        email: Boolean(user.passwordHash) && !established,
      },
    };
  }
}
