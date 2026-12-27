import { randomUUID } from 'node:crypto';

import { generateAuthenticationOptions, generateRegistrationOptions } from '@simplewebauthn/server';
import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { z } from 'zod';

import { requirePersonalVaultBackup } from '../../db/passkey-removal';
import { completeEnrollment } from '../recovery/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { lastMethod, lockIdentity, lockSession, principal, type Principal } from '../shared/identity';
import type { Factor } from '../totp/service';
import { requireFresh } from '../shared/security';

import {
  authenticationPurpose,
  isCombinedCeremony,
  passkeyHash,
  PasskeyChallenges,
  type ChallengePurpose,
} from './challenges';
import {
  combinedAuthenticationCredentials,
  hasCombinedRegistration,
  registrationExclusions,
  requireAssertionCandidate,
  requireBackupEligibility,
  requireUserHandle,
  requireTopLevel,
  vaultAssertionOptions,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
} from './combined-ceremony';
import type { authenticationResponseSchema, registrationResponseSchema } from './contract';
import { FirstPasskeyProof, requireNoActivePasskey } from './first-proof';
import { passkeyProviderName } from './provider-name';

const { credentials, sessions, users } = authSchema;

type AuthenticationResponse = z.output<typeof authenticationResponseSchema>;
type RegistrationResponse = z.output<typeof registrationResponseSchema>;
type CredentialPurpose = typeof credentials.$inferSelect.purpose;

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
  private readonly challenges = inject(PasskeyChallenges);
  private readonly firstProof = inject(FirstPasskeyProof);

  async registrationOptions(
    sid: string,
    user?: Express.User,
    email?: string,
    purpose: CredentialPurpose = 'sign-in',
    first?: { flowId: string; factor: Factor },
  ) {
    if (first) {
      await this.firstProof.reserve(sid, user!, first.flowId);
    } else {
      this.requireEnrollment(user, purpose);
    }

    const subjectId = user?.id ?? randomUUID();
    const rpId = this.relyingParty(purpose);
    const accountName = user?.email ?? email ?? 'Nive account';
    const legacyOwner = first ? undefined : user?.id;
    const excludeCredentials = await registrationExclusions(this.database, legacyOwner, purpose, rpId);

    const options = await generateRegistrationOptions({
      rpName: purpose === 'vault-unlock' ? 'Nive Vault' : 'Nive',
      rpID: rpId,
      userID: Buffer.from(subjectId),
      userName: accountName,
      userDisplayName: accountName,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials,
    });

    if (first) {
      const challengeId = await this.database.transaction(async (tx) => {
        const identity = await lockIdentity(tx, sid, user!);
        const binding = await this.firstProof.verify(tx, sid, identity, first.flowId, first.factor);

        return this.challenges.write(tx, sid, 'combined-enrollment', options.challenge, { subjectId, binding });
      });

      return { challengeId, options };
    }

    const challengeId = await this.challenges.issue(sid, this.enrollmentPurpose(purpose, user), options.challenge, {
      subjectId,
      email,
    });

    return { challengeId, options };
  }

  async register(
    sid: string,
    challengeId: string,
    response: RegistrationResponse,
    label: string | undefined,
    context?: { user?: Express.User; origin?: string; purpose?: 'sign-in' | 'combined'; first?: true },
  ): Promise<Principal & { credentialId: string }>;
  async register(
    sid: string,
    challengeId: string,
    response: RegistrationResponse,
    label: string | undefined,
    context: { user: Express.User; origin: string; purpose: 'vault-unlock' },
  ): Promise<void>;
  async register(
    sid: string,
    challengeId: string,
    response: RegistrationResponse,
    label: string | undefined,
    context: { user?: Express.User; origin?: string; purpose?: CredentialPurpose; first?: true } = {},
  ): Promise<(Principal & { credentialId: string }) | void> {
    const { user, origin = this.config.origin, purpose = 'sign-in', first } = context;

    if (first) {
      this.firstProof.requireEligible(user!);
    } else {
      this.requireEnrollment(user, purpose);
    }

    const ceremony = first ? 'combined-enrollment' : this.enrollmentPurpose(purpose, user);
    const combined = isCombinedCeremony(ceremony);
    const read = combined
      ? this.challenges.read(sid, challengeId, ceremony)
      : this.challenges.consume(sid, challengeId, ceremony);
    const pending = await read;

    requireTopLevel(response.response.clientDataJSON);

    if (user && pending.subjectId !== user.id) {
      throw new HttpError(400, 'challenge_invalid');
    }

    const info = await verifyPasskeyRegistration(
      response,
      origin,
      this.relyingParty(purpose),
      (value) => passkeyHash(value) === pending.challengeHash,
    );
    const id = randomUUID();

    return this.database.transaction(async (tx) => {
      if (user) {
        const identity = await lockIdentity(tx, sid, user);

        if (first) {
          await this.firstProof.recheck(tx, identity, pending.binding);
        } else {
          await requireNoActivePasskey(tx, user.id, 'combined');
        }
      }

      await lockSession(tx, sid);

      if (combined) {
        await this.challenges.remove(tx, sid, challengeId, ceremony);
      }

      if (!user) {
        await tx.insert(users).values({ id: pending.subjectId!, email: pending.email });
      }

      const [inserted] = await tx
        .insert(credentials)
        .values({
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
        })
        .onConflictDoNothing({ target: credentials.credentialId })
        .returning({ id: credentials.id });

      if (!inserted) {
        throw new HttpError(400, 'passkey_invalid');
      }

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

  hasCombinedRegistration(credentialId: string, userId: string) {
    return hasCombinedRegistration(this.database, credentialId, userId);
  }

  async authenticationOptions(
    sid: string,
    purpose: 'sign-in' | 'combined' = 'sign-in',
    constraint?: { credentialId?: string; subjectId?: string; intent?: string },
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
    const challengeId = await this.challenges.issue(
      sid,
      constraint?.intent ? 'combined-step-up' : authenticationPurpose(purpose),
      options.challenge,
      {
        subjectId: allowed?.[0].userId,
        binding: constraint?.intent ? passkeyHash(constraint.intent) : constraint?.credentialId,
      },
    );

    return { challengeId, options };
  }

  async authenticate(
    sid: string,
    challengeId: string,
    response: AuthenticationResponse,
    context: { enrollment?: Express.User; origin?: string; purpose?: 'sign-in' | 'combined'; intent?: string } = {},
  ) {
    const { enrollment, origin = this.config.origin, purpose = 'sign-in', intent } = context;
    const pending = await this.challenges.consume(
      sid,
      challengeId,
      intent ? 'combined-step-up' : authenticationPurpose(purpose),
      intent ? passkeyHash(intent) : undefined,
    );

    if (!intent && pending.binding && pending.binding !== response.id) {
      throw new HttpError(400, 'passkey_invalid');
    }

    const rpId = this.relyingParty(purpose);

    requireTopLevel(response.response.clientDataJSON);

    const candidate = await requireAssertionCandidate(
      this.database,
      response.id,
      purpose,
      pending.subjectId,
      enrollment,
    );

    return this.database.transaction(async (tx) => {
      const [identity] = await tx.select().from(users).where(eq(users.id, candidate.userId)).for('update');

      await lockSession(tx, sid);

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
        (value) => passkeyHash(value) === pending.challengeHash,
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

        return completeEnrollment(tx, identity, grant, sid, {
          method: 'passkey',
          methodId: credential.id,
          config: this.config,
        });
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
      createdAt: credential.createdAt.toISOString(),
      lastUsedAt: credential.lastUsedAt?.toISOString() ?? null,
      providerName: passkeyProviderName(aaguid),
      ...(purpose === 'vault-unlock' && { credentialId }),
      ...(credentialPurpose === 'combined' && { combined: true }),
    }));
  }

  async vaultCredentialIds(user: Express.User): Promise<string[]> {
    const rows = await this.vaultCredentials(user.id);

    return rows.flatMap(({ credentialId, purpose }) => (purpose === 'combined' ? [credentialId] : []));
  }

  async rename(sid: string, user: Express.User, id: string, label: string, purpose: CredentialPurpose = 'sign-in') {
    requireFresh(user, this.config);

    await this.database.transaction(async (tx) => {
      await lockIdentity(tx, sid, user);

      await lockSession(tx, sid);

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

      await lockSession(tx, sid);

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
    const challengeId = await this.challenges.issue(sid, 'vault-authentication', result.options.challenge, {
      subjectId: user.id,
    });

    return { challengeId, ...result };
  }

  async verifyVaultAuthentication(sid: string, user: Express.User, id: string, response: AuthenticationResponse) {
    const pending = await this.challenges.consume(sid, id, 'vault-authentication');

    if (pending.subjectId !== user.id) {
      throw new HttpError(400, 'challenge_invalid');
    }

    await this.database.transaction(async (tx) => {
      await lockSession(tx, sid);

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

      requireTopLevel(response.response.clientDataJSON);
      requireUserHandle(response.response.userHandle, key.userId);

      const info = await verifyPasskeyAssertion(
        response,
        key,
        this.config.origin,
        this.config.vaultRpId,
        (value) => passkeyHash(value) === pending.challengeHash,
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

    if (!user || purpose !== 'sign-in') {
      return;
    }

    if (
      this.config.singlePasskeySignup === 'on' &&
      !user.grantId &&
      (user.method === 'password' || user.method === 'google')
    ) {
      throw new HttpError(409, 'combined_signup_required');
    }

    requireFresh(user, this.config);
  }

  private activeForRp(userId: string, purpose: CredentialPurpose) {
    return and(activeCredentials(userId, purpose), eq(credentials.rpId, this.relyingParty(purpose)));
  }

  private relyingParty(purpose: CredentialPurpose): string {
    return purpose === 'sign-in' ? this.config.rpId : this.config.vaultRpId;
  }

  private enrollmentPurpose(purpose: CredentialPurpose, user?: Express.User): ChallengePurpose {
    if (purpose === 'vault-unlock') {
      return 'vault-enrollment';
    }

    if (purpose === 'combined') {
      return 'combined-signup';
    }

    return user ? 'enrollment' : 'signup';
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
}
