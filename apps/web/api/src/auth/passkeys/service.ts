import { createHash, randomUUID } from 'node:crypto';

import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';

import { requirePersonalVaultBackup } from '../../db/passkey-removal';
import { completeEnrollment } from '../recovery/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { lastMethod, lockIdentity, principal, type Principal } from '../shared/identity';
import { requireFresh } from '../shared/security';

import {
  authenticationPurpose,
  combinedAuthenticationCredentials,
  hasCombinedRegistration,
  boundChallenge,
  isCombinedCeremony,
  requireBackupEligibility,
  requireCombinedVaultAssertion,
  requireUserHandle,
  requireChallenge,
  requireTopLevel,
  vaultAssertionOptions,
  verifyPasskeyAssertion,
} from './combined-ceremony';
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
    context?: { user?: Express.User; origin?: string; purpose?: 'sign-in' | 'combined' },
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
    const ceremony = this.enrollmentPurpose(purpose, user);
    const combined = isCombinedCeremony(ceremony);
    const read = combined
      ? this.readCombinedChallenge(sid, challengeId, ceremony)
      : this.consume(sid, challengeId, ceremony);
    const pending = await read;

    if (combined) {
      requireTopLevel(response.response.clientDataJSON);
    }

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
        await lockIdentity(tx, sid, user);
      }

      await this.lockSession(tx, sid);

      if (combined) {
        await this.deleteChallenge(tx, sid, challengeId, ceremony);
      }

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

  hasCombinedRegistration(credentialId: string) {
    return hasCombinedRegistration(this.database, credentialId);
  }

  async authenticationOptions(
    sid: string,
    purpose: 'sign-in' | 'combined' = 'sign-in',
    constraint?: { credentialId?: string; subjectId?: string },
  ) {
    let allowed: Awaited<ReturnType<typeof combinedAuthenticationCredentials>> | undefined;

    if (constraint) {
      const candidates = await combinedAuthenticationCredentials(this.database, this.config.vaultRpId, constraint);

      allowed = candidates;
    }

    const options = await generateAuthenticationOptions({
      rpID: this.relyingParty(purpose),
      userVerification: 'required',
      ...(allowed && { allowCredentials: allowed.map(({ credentialId }) => ({ id: credentialId })) }),
    });
    const challengeId = await this.challenge(
      sid,
      authenticationPurpose(purpose),
      options.challenge,
      allowed?.[0].userId,
    );

    return { challengeId, options };
  }

  async authenticate(
    sid: string,
    challengeId: string,
    response: AuthenticationResponseJSON,
    context: { enrollment?: Express.User; origin?: string; purpose?: 'sign-in' | 'combined' } = {},
  ) {
    const { enrollment, origin = this.config.origin, purpose = 'sign-in' } = context;
    const pending = await this.consume(sid, challengeId, authenticationPurpose(purpose));
    const rpId = this.relyingParty(purpose);

    if (purpose === 'combined') {
      requireTopLevel(response.response.clientDataJSON);
    }

    const [candidate] = await this.database.select().from(credentials).where(eq(credentials.credentialId, response.id));

    if (candidate?.purpose !== purpose) {
      throw new HttpError(400, 'passkey_invalid');
    }

    if (pending.subjectId && pending.subjectId !== candidate.userId) {
      throw new AuthHttpError(403, 'identity_mismatch');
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

      if (credential?.rpId !== rpId || credential.purpose !== purpose) {
        throw new HttpError(400, 'passkey_invalid');
      }

      requireUserHandle(response.response.userHandle, credential.userId, purpose === 'combined' && !pending.subjectId);
      const info = await verifyPasskeyAssertion(
        response,
        credential,
        origin,
        rpId,
        (value) => hash(value) === pending.challengeHash,
      );

      requireBackupEligibility(info.credentialDeviceType, credential.backupEligible);

      await tx
        .update(credentials)
        .set({
          counter: info.newCounter,
          backupState: info.credentialBackedUp,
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
        purpose: credentials.purpose,
        label: credentials.label,
        labelIsCustom: credentials.labelIsCustom,
        aaguid: credentials.aaguid,
        createdAt: credentials.createdAt,
        lastUsedAt: credentials.lastUsedAt,
        backupEligible: credentials.backupEligible,
        backupState: credentials.backupState,
      })
      .from(credentials)
      .where(this.visibleCredentials(user.id, purpose));

    return result.map(({ aaguid, credentialId, purpose: credentialPurpose, ...credential }) => ({
      ...credential,
      providerName: passkeyProviderName(aaguid),
      ...(purpose === 'vault-unlock' && { credentialId }),
      ...(credentialPurpose === 'combined' && { combined: true }),
    }));
  }

  async vaultCredentialIds(user: Express.User): Promise<string[]> {
    const rows = await this.vaultCredentials(user.id);

    return rows.map(({ credentialId }) => credentialId);
  }

  async rename(sid: string, user: Express.User, id: string, label: string, purpose: CredentialPurpose = 'sign-in') {
    requireFresh(user, this.config);

    await this.database.transaction(async (tx) => {
      await lockIdentity(tx, sid, user);

      await this.lockSession(tx, sid);

      const updated = await tx
        .update(credentials)
        .set({ label, labelIsCustom: true, updatedAt: new Date() })
        .where(and(eq(credentials.id, id), this.manageableCredentials(user.id, purpose)))
        .returning({ id: credentials.id });

      if (!updated.length) {
        throw new HttpError(404, 'credential_not_found');
      }
    });
  }

  async revoke(sid: string, user: Express.User, id: string, purpose: CredentialPurpose = 'sign-in') {
    requireFresh(user, this.config);

    await this.database.transaction(async (tx) => {
      await lockIdentity(tx, sid, user);

      await this.lockSession(tx, sid);

      const [owned] = await tx
        .select()
        .from(credentials)
        .where(and(eq(credentials.id, id), this.manageableCredentials(user.id, purpose)));

      if (!owned) {
        throw new HttpError(404, 'credential_not_found');
      }

      if (owned.purpose === 'combined') {
        await requirePersonalVaultBackup(tx, user.id);
      }

      if (owned.purpose !== 'vault-unlock') {
        const [identity] = await tx.select().from(users).where(eq(users.id, user.id));

        await lastMethod(tx, identity, 'passkey', id, Boolean(this.config.googleClientId));
      }

      await tx.update(credentials).set({ revokedAt: new Date(), updatedAt: new Date() }).where(eq(credentials.id, id));

      if (owned.purpose === 'vault-unlock') {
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
    const rows = await this.vaultCredentials(user.id);
    const result = await vaultAssertionOptions(this.config.vaultRpId, rows);
    const challengeId = await this.challenge(sid, 'vault-authentication', result.options.challenge, user.id);

    return { challengeId, ...result };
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
            this.visibleCredentials(user.id, 'vault-unlock'),
          ),
        )
        .for('update');

      if (!key) {
        throw new HttpError(400, 'passkey_invalid');
      }

      if (key.purpose === 'combined') {
        requireCombinedVaultAssertion(response);
        requireUserHandle(response.response.userHandle, key.userId);
      }

      const info = await verifyPasskeyAssertion(
        response,
        key,
        this.config.origin,
        this.config.vaultRpId,
        (value) => hash(value) === pending.challengeHash,
      );

      if (key.purpose === 'combined') {
        requireBackupEligibility(info.credentialDeviceType, key.backupEligible);
      }

      await tx
        .update(credentials)
        .set({
          counter: info.newCounter,
          backupState: info.credentialBackedUp,
          lastUsedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(credentials.id, key.id));
    });
  }

  private requireEnrollment(user: Express.User | undefined, purpose: CredentialPurpose) {
    if (purpose === 'combined' && (user || this.config.singlePasskeySignup === 'off')) {
      throw new AuthHttpError(403, 'permission_denied');
    }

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
    return purpose === 'sign-in' ? this.config.rpId : this.config.vaultRpId;
  }

  private enrollmentPurpose(purpose: CredentialPurpose, user?: Express.User): Purpose {
    if (purpose === 'vault-unlock') {
      return 'vault-enrollment';
    }

    if (purpose === 'combined') {
      return 'combined-signup';
    }

    return user ? 'enrollment' : 'signup';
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
        ...(isCombinedCeremony(purpose) && { rpId: this.config.vaultRpId, origin: this.config.origin }),
        expiresAt: new Date(Date.now() + this.config.challengeMaxAge),
      });
    });

    return id;
  }

  private async consume(sid: string, id: string, purpose: Purpose) {
    // Consumption commits before cryptographic verification: even a failed attempt cannot reuse it.
    return this.database.transaction(async (tx) => {
      await this.lockSession(tx, sid);

      return this.deleteChallenge(tx, sid, id, purpose);
    });
  }

  private vaultCredentials(userId: string) {
    return this.database
      .select({ credentialId: credentials.credentialId, purpose: credentials.purpose })
      .from(credentials)
      .where(this.visibleCredentials(userId, 'vault-unlock'));
  }

  private visibleCredentials(userId: string, purpose: CredentialPurpose) {
    return or(this.activeForRp(userId, purpose), this.activeForRp(userId, 'combined'));
  }

  private manageableCredentials(userId: string, purpose: CredentialPurpose) {
    // Combined removal runs through vault settings so it receives the local backup check.
    return purpose === 'vault-unlock' ? this.visibleCredentials(userId, purpose) : this.activeForRp(userId, purpose);
  }

  private async readCombinedChallenge(sid: string, id: string, purpose: Purpose) {
    // Finish registration and consume its challenge together, so a transient database failure can be retried.
    const [pending] = await this.database
      .select()
      .from(challenges)
      .where(boundChallenge(this.config, sid, id, purpose));

    return requireChallenge(pending);
  }

  private async deleteChallenge(tx: Transaction, sid: string, id: string, purpose: Purpose) {
    const [pending] = await tx
      .delete(challenges)
      .where(boundChallenge(this.config, sid, id, purpose))
      .returning();

    return requireChallenge(pending);
  }
}
