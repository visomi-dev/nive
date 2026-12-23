import { createHash, randomUUID } from 'node:crypto';

import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import { completeEnrollment } from '../recovery/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { lastMethod, lockIdentity, principal, type Principal } from '../shared/identity';
import { requireFresh } from '../shared/security';

import { passkeyProviderName } from './provider-name';

const { challenges, credentials, sessions, users } = authSchema;

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type Purpose = typeof challenges.$inferSelect.purpose;
type CredentialPurpose = typeof credentials.$inferSelect.purpose;
const hash = (challenge: string) => createHash('sha256').update(challenge).digest('hex');

function activeCredentials(userId: string, purpose: CredentialPurpose = 'sign-in') {
  return and(
    eq(credentials.userId, userId),
    eq(credentials.purpose, purpose),
    isNull(credentials.revokedAt),
    isNull(credentials.pendingGrantId),
  );
}

export class Passkeys {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);

  async registrationOptions(sid: string, user?: Express.User, email?: string, purpose: CredentialPurpose = 'sign-in') {
    this.requireEnrollment(user, purpose);

    const subjectId = user?.id ?? randomUUID();
    let existing: (typeof credentials.$inferSelect)[] = [];

    if (user) {
      const owned = await this.database
        .select()
        .from(credentials)
        .where(
          and(
            eq(credentials.userId, user.id),
            eq(credentials.purpose, purpose),
            eq(credentials.rpId, this.relyingParty(purpose)),
            isNull(credentials.revokedAt),
          ),
        );

      existing = owned;
    }

    const options = await generateRegistrationOptions({
      rpName: purpose === 'vault-unlock' ? 'Nive Vault' : 'Nive',
      rpID: this.relyingParty(purpose),
      userID: Buffer.from(subjectId),
      userName: user?.email ?? email ?? 'Nive account',
      userDisplayName: user?.email ?? email ?? 'Nive account',
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      ...(purpose === 'vault-unlock' && { extensions: { prf: {} } }),
      excludeCredentials: existing.map((item) => ({
        id: item.credentialId,
        transports: item.transports as AuthenticatorTransport[],
      })),
    });
    const challengeId = await this.challenge(
      sid,
      this.enrollmentPurpose(purpose, user),
      options.challenge,
      subjectId,
      email,
    );

    return { challengeId, options };
  }

  async register(
    sid: string,
    challengeId: string,
    response: RegistrationResponseJSON,
    label: string | undefined,
    context?: { user?: Express.User; origin?: string; purpose?: 'sign-in' },
  ): Promise<Principal & { credentialId: string }>;
  async register(
    sid: string,
    challengeId: string,
    response: RegistrationResponseJSON,
    label: string | undefined,
    context: { user: Express.User; origin: string; purpose: 'vault-unlock' },
  ): Promise<void>;
  async register(
    sid: string,
    challengeId: string,
    response: RegistrationResponseJSON,
    label: string | undefined,
    context: { user?: Express.User; origin?: string; purpose?: CredentialPurpose } = {},
  ): Promise<(Principal & { credentialId: string }) | void> {
    const { user, origin = this.config.origin, purpose = 'sign-in' } = context;

    this.requireEnrollment(user, purpose);
    const pending = await this.consume(sid, challengeId, this.enrollmentPurpose(purpose, user));

    if (user && pending.subjectId !== user.id) {
      throw new HttpError(400, 'challenge_invalid');
    }

    let verified;

    try {
      const result = await verifyRegistrationResponse({
        response,
        expectedChallenge: (value) => hash(value) === pending.challengeHash,
        expectedOrigin: origin,
        expectedRPID: this.relyingParty(purpose),
        requireUserPresence: true,
        requireUserVerification: true,
      });

      verified = result;
    } catch {
      throw new HttpError(400, 'passkey_invalid');
    }

    if (!verified.verified) {
      throw new HttpError(400, 'passkey_invalid');
    }

    const info = verified.registrationInfo;
    const id = randomUUID();

    return this.database.transaction(async (tx) => {
      if (user) {
        await this.lockUser(tx, user, sid);
      }

      await this.lockSession(tx, sid);

      if (!user) {
        await tx.insert(users).values({ id: pending.subjectId!, email: pending.email });
      }

      await tx.insert(credentials).values({
        id,
        userId: pending.subjectId!,
        credentialId: info.credential.id,
        publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
        counter: info.credential.counter,
        transports: info.credential.transports ?? [],
        aaguid: info.aaguid,
        backupEligible: info.credentialDeviceType === 'multiDevice',
        backupState: info.credentialBackedUp,
        rpId: this.relyingParty(purpose),
        purpose,
        label: label ?? 'Passkey',
        labelIsCustom: label !== undefined,
        pendingGrantId: user?.grantId,
      });

      if (purpose === 'vault-unlock') {
        return;
      }

      const [identity] = await tx.select().from(users).where(eq(users.id, pending.subjectId!));

      return {
        ...principal(identity, 'passkey', id, user?.grantId ? 'enrollment' : undefined),
        ...(user ? { authenticatedAt: user.authenticatedAt, secondFactor: user.secondFactor } : {}),
        ...(user?.grantId ? { grantId: user.grantId } : {}),
      };
    });
  }

  async authenticationOptions(sid: string) {
    const options = await generateAuthenticationOptions({ rpID: this.config.rpId, userVerification: 'required' });
    const challengeId = await this.challenge(sid, 'authentication', options.challenge);

    return { challengeId, options };
  }

  async authenticate(
    sid: string,
    challengeId: string,
    response: AuthenticationResponseJSON,
    enrollment?: Express.User,
    origin = this.config.origin,
  ) {
    const pending = await this.consume(sid, challengeId, 'authentication');

    const [candidate] = await this.database.select().from(credentials).where(eq(credentials.credentialId, response.id));

    if (candidate?.purpose !== 'sign-in') {
      throw new HttpError(400, 'passkey_invalid');
    }

    const pendingGrant = candidate.pendingGrantId;
    const enrollmentMismatch =
      pendingGrant && (enrollment?.grantId !== pendingGrant || enrollment.methodId !== candidate.id);

    if (enrollmentMismatch) {
      throw new HttpError(400, 'passkey_invalid');
    }

    return this.database.transaction(async (tx) => {
      const [identity] = await tx.select().from(users).where(eq(users.id, candidate.userId)).for('update');

      await this.lockSession(tx, sid);

      const [credential] = await tx
        .select()
        .from(credentials)
        .where(and(eq(credentials.credentialId, response.id), isNull(credentials.revokedAt)))
        .for('update');

      if (
        credential?.rpId !== this.config.rpId ||
        credential.purpose !== 'sign-in' ||
        (response.response.userHandle &&
          response.response.userHandle !== Buffer.from(credential.userId).toString('base64url'))
      ) {
        throw new HttpError(400, 'passkey_invalid');
      }

      let verified;

      try {
        const result = await verifyAuthenticationResponse({
          response,
          credential: {
            id: credential.credentialId,
            publicKey: Buffer.from(credential.publicKey, 'base64url'),
            counter: credential.counter,
            transports: credential.transports,
          },
          expectedChallenge: (value) => hash(value) === pending.challengeHash,
          expectedOrigin: origin,
          expectedRPID: this.config.rpId,
          requireUserVerification: true,
        });

        verified = result;
      } catch {
        throw new HttpError(400, 'passkey_invalid');
      }

      if (
        !verified.verified ||
        (verified.authenticationInfo.credentialDeviceType === 'multiDevice') !== credential.backupEligible
      ) {
        throw new HttpError(400, 'passkey_invalid');
      }

      await tx
        .update(credentials)
        .set({
          counter: verified.authenticationInfo.newCounter,
          backupState: verified.authenticationInfo.credentialBackedUp,
          lastUsedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(credentials.id, credential.id));

      if (credential.pendingGrantId) {
        const [grant] = await tx
          .select()
          .from(authSchema.flows)
          .where(
            and(
              eq(authSchema.flows.id, credential.pendingGrantId),
              eq(authSchema.flows.sessionId, sid),
              isNull(authSchema.flows.consumedAt),
              gt(authSchema.flows.expiresAt, new Date()),
            ),
          )
          .for('update');

        if (!grant) {
          throw new HttpError(400, 'challenge_invalid');
        }

        return completeEnrollment(tx, identity, grant, sid, { method: 'passkey', methodId: credential.id });
      }

      return principal(identity, 'passkey', credential.id);
    });
  }

  async list(user: Express.User, purpose: CredentialPurpose = 'sign-in') {
    const result = await this.database
      .select({
        id: credentials.id,
        credentialId: credentials.credentialId,
        label: credentials.label,
        labelIsCustom: credentials.labelIsCustom,
        aaguid: credentials.aaguid,
        createdAt: credentials.createdAt,
        lastUsedAt: credentials.lastUsedAt,
        backupEligible: credentials.backupEligible,
        backupState: credentials.backupState,
      })
      .from(credentials)
      .where(this.activeForRp(user.id, purpose));

    return result.map(({ aaguid, credentialId, ...credential }) => ({
      ...credential,
      providerName: passkeyProviderName(aaguid),
      ...(purpose === 'vault-unlock' && { credentialId }),
    }));
  }

  async vaultCredentialIds(user: Express.User): Promise<string[]> {
    const result = await this.database
      .select({ credentialId: credentials.credentialId })
      .from(credentials)
      .where(this.activeForRp(user.id, 'vault-unlock'));

    return result.map(({ credentialId }) => credentialId);
  }

  async rename(sid: string, user: Express.User, id: string, label: string, purpose: CredentialPurpose = 'sign-in') {
    requireFresh(user, this.config);

    await this.database.transaction(async (tx) => {
      await this.lockUser(tx, user, sid);

      await this.lockSession(tx, sid);

      const updated = await tx
        .update(credentials)
        .set({ label, labelIsCustom: true, updatedAt: new Date() })
        .where(and(eq(credentials.id, id), this.activeForRp(user.id, purpose)))
        .returning({ id: credentials.id });

      if (!updated.length) {
        throw new HttpError(404, 'credential_not_found');
      }
    });
  }

  async revoke(sid: string, user: Express.User, id: string, purpose: CredentialPurpose = 'sign-in') {
    requireFresh(user, this.config);

    await this.database.transaction(async (tx) => {
      await this.lockUser(tx, user, sid);

      await this.lockSession(tx, sid);

      const owned = await tx.select().from(credentials).where(this.activeForRp(user.id, purpose));

      if (owned.every((credential) => !(credential.id === id))) {
        throw new HttpError(404, 'credential_not_found');
      }

      if (purpose === 'sign-in') {
        const [identity] = await tx.select().from(users).where(eq(users.id, user.id));

        await lastMethod(tx, identity, 'passkey', id, Boolean(this.config.googleClientId));
      }

      await tx.update(credentials).set({ revokedAt: new Date(), updatedAt: new Date() }).where(eq(credentials.id, id));

      if (purpose === 'vault-unlock') {
        return;
      }

      // Invalidate sessions authenticated with this credential, including a concurrently loaded snapshot.
      await tx
        .update(sessions)
        .set({ revokedAt: new Date(), expire: new Date(0), sess: {} })
        .where(
          and(
            sql`${sessions.sess}->'passport'->'user'->>'id' = ${user.id}`,
            sql`${sessions.sess}->'passport'->'user'->>'credentialId' = ${id}`,
          ),
        );
    });
  }

  async vaultAuthenticationOptions(sid: string, user: Express.User) {
    const credentialIds = await this.vaultCredentialIds(user);
    const options = await generateAuthenticationOptions({
      rpID: this.config.vaultRpId,
      userVerification: 'required',
      allowCredentials: credentialIds.map((id) => ({ id })),
    });
    const challengeId = await this.challenge(sid, 'vault-authentication', options.challenge, user.id);

    return { challengeId, options };
  }

  async verifyVaultAuthentication(sid: string, user: Express.User, id: string, response: AuthenticationResponseJSON) {
    const pending = await this.consume(sid, id, 'vault-authentication');

    if (pending.subjectId !== user.id) {
      throw new HttpError(400, 'challenge_invalid');
    }

    await this.database.transaction(async (tx) => {
      await this.lockSession(tx, sid);

      const [key] = await tx
        .select()
        .from(credentials)
        .where(
          and(
            eq(credentials.credentialId, response.id),
            eq(credentials.rpId, this.config.vaultRpId),
            activeCredentials(user.id, 'vault-unlock'),
          ),
        )
        .for('update');

      if (!key) {
        throw new HttpError(400, 'passkey_invalid');
      }

      const verified = await verifyAuthenticationResponse({
        response,
        credential: {
          id: key.credentialId,
          publicKey: Buffer.from(key.publicKey, 'base64url'),
          counter: key.counter,
          transports: key.transports,
        },
        expectedChallenge: (value) => hash(value) === pending.challengeHash,
        expectedOrigin: this.config.origin,
        expectedRPID: this.config.vaultRpId,
        requireUserVerification: true,
      }).catch(() => {
        throw new HttpError(400, 'passkey_invalid');
      });

      if (!verified.verified) {
        throw new HttpError(400, 'passkey_invalid');
      }

      await tx
        .update(credentials)
        .set({
          counter: verified.authenticationInfo.newCounter,
          backupState: verified.authenticationInfo.credentialBackedUp,
          lastUsedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(credentials.id, key.id));
    });
  }

  private requireEnrollment(user: Express.User | undefined, purpose: CredentialPurpose) {
    if (purpose === 'vault-unlock' && user?.level !== 'full') {
      throw new AuthHttpError(403, 'permission_denied');
    }

    if (user && purpose === 'sign-in') {
      requireFresh(user, this.config);
    }
  }

  private activeForRp(userId: string, purpose: CredentialPurpose) {
    return and(activeCredentials(userId, purpose), eq(credentials.rpId, this.relyingParty(purpose)));
  }

  private relyingParty(purpose: CredentialPurpose): string {
    return purpose === 'vault-unlock' ? this.config.vaultRpId : this.config.rpId;
  }

  private enrollmentPurpose(purpose: CredentialPurpose, user?: Express.User): Purpose {
    if (purpose === 'vault-unlock') {
      return 'vault-enrollment';
    }

    return user ? 'enrollment' : 'signup';
  }

  private async lockUser(tx: Transaction, user: Express.User, sid: string) {
    await lockIdentity(tx, sid, user);
  }

  private async lockSession(tx: Transaction, sid: string) {
    const [active] = await tx
      .select()
      .from(sessions)
      .where(and(eq(sessions.sid, sid), isNull(sessions.revokedAt), gt(sessions.expire, new Date())))
      .for('update');

    if (!active) {
      throw new AuthHttpError(401, 'session_expired');
    }
  }

  private async challenge(sid: string, purpose: Purpose, value: string, subjectId?: string, email?: string) {
    const id = randomUUID();

    await this.database.transaction(async (tx) => {
      await this.lockSession(tx, sid);

      await tx.delete(challenges).where(eq(challenges.sessionId, sid));

      await tx.insert(challenges).values({
        id,
        sessionId: sid,
        purpose,
        subjectId,
        email,
        challengeHash: hash(value),
        expiresAt: new Date(Date.now() + this.config.challengeMaxAge),
      });
    });

    return id;
  }

  private async consume(sid: string, id: string, purpose: Purpose) {
    // Consumption commits before cryptographic verification: even a failed attempt cannot reuse it.
    return this.database.transaction(async (tx) => {
      await this.lockSession(tx, sid);

      const [pending] = await tx
        .delete(challenges)
        .where(
          and(
            eq(challenges.id, id),
            eq(challenges.sessionId, sid),
            eq(challenges.purpose, purpose),
            gt(challenges.expiresAt, new Date()),
          ),
        )
        .returning();

      if (!pending) {
        throw new HttpError(400, 'challenge_invalid');
      }

      return pending;
    });
  }
}
