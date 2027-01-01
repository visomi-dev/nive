import { randomUUID } from 'node:crypto';

import { generateAuthenticationOptions, generateRegistrationOptions } from '@simplewebauthn/server';
import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { z } from 'zod';

import { requirePersonalVaultBackup } from '../../db/passkey-removal';
import type { ChangeAuthorization } from '../change-proof/reference';
import { ChangeProof } from '../change-proof/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { lastMethod, lockIdentity, lockSession, principal, type Principal } from '../shared/identity';
import type { Factor } from '../totp/service';
import { requireFresh } from '../shared/security';

import { passkeyHash, PasskeyChallenges } from './challenges';
import {
  combinedAuthenticationCredentials,
  credentialWriteFailed,
  requireAssertionCandidate,
  requireBackupEligibility,
  requireUserHandle,
  requireTopLevel,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
} from './combined-ceremony';
import type { authenticationResponseSchema, registrationResponseSchema } from './contract';
import { FirstPasskeyProof } from './first-proof';
import { passkeyProviderName } from './provider-name';

const { credentials, sessions, users } = authSchema;

type AuthenticationResponse = z.output<typeof authenticationResponseSchema>;
type RegistrationResponse = z.output<typeof registrationResponseSchema>;

export class Passkeys {
  private readonly database = inject<Database>(DATABASE);
  private readonly changeProof = inject(ChangeProof);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly challenges = inject(PasskeyChallenges);
  private readonly firstProof = inject(FirstPasskeyProof);

  async registrationOptions(
    sid: string,
    user?: Express.User,
    email?: string,
    first?: { flowId: string; factor: Factor },
  ) {
    if (first) {
      await this.firstProof.reserve(sid, user!, first.flowId);
    } else if (user) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const subjectId = user?.id ?? randomUUID();
    const accountName = user?.email ?? email ?? 'Nive account';

    const options = await generateRegistrationOptions({
      rpName: 'Nive',
      rpID: this.config.vaultRpId,
      userID: Buffer.from(subjectId),
      userName: accountName,
      userDisplayName: accountName,
      attestationType: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });

    if (first) {
      const challengeId = await this.database.transaction(async (tx) => {
        const identity = await lockIdentity(tx, sid, user!);
        const binding = await this.firstProof.verify(tx, sid, identity, first.flowId, first.factor);

        return this.challenges.write(tx, sid, 'combined-enrollment', options.challenge, { subjectId, binding });
      });

      return { challengeId, options };
    }

    const challengeId = await this.challenges.issue(sid, 'combined-signup', options.challenge, {
      subjectId,
      email,
    });

    return { challengeId, options };
  }

  async register(
    sid: string,
    challengeId: string,
    response: RegistrationResponse,
    { user, first }: { user?: Express.User; first?: true },
  ): Promise<Principal & { credentialId: string }> {
    if (first) {
      this.firstProof.requireEligible(user!);
    } else if (user) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    const ceremony = first ? 'combined-enrollment' : 'combined-signup';
    const pending = await this.challenges.read(sid, challengeId, ceremony);

    requireTopLevel(response.response.clientDataJSON);

    if (user && pending.subjectId !== user.id) {
      throw new HttpError(400, 'challenge_invalid');
    }

    const info = await verifyPasskeyRegistration(
      response,
      this.config.origin,
      this.config.vaultRpId,
      (value) => passkeyHash(value) === pending.challengeHash,
    );
    const id = randomUUID();

    return this.database.transaction(async (tx) => {
      if (user) {
        const identity = await lockIdentity(tx, sid, user);

        await this.firstProof.recheck(tx, identity, pending.binding);
      }

      await lockSession(tx, sid);

      await this.challenges.remove(tx, sid, challengeId, ceremony);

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
          rpId: this.config.vaultRpId,
          purpose: 'combined',
          labelIsCustom: false,
        })
        .onConflictDoNothing({ target: credentials.credentialId })
        .returning({ id: credentials.id })
        .catch(credentialWriteFailed);

      if (!inserted) {
        throw new HttpError(400, 'passkey_invalid');
      }

      const [identity] = await tx.select().from(users).where(eq(users.id, pending.subjectId!));

      return {
        ...principal(identity, 'passkey', id),
        ...(user ? { authenticatedAt: user.authenticatedAt, secondFactor: user.secondFactor } : {}),
      };
    });
  }

  async authenticationOptions(
    sid: string,
    constraint?: { credentialId?: string; subjectId?: string; intent?: string },
  ) {
    let allowed: Awaited<ReturnType<typeof combinedAuthenticationCredentials>> | undefined;

    if (constraint) {
      const candidates = await combinedAuthenticationCredentials(this.database, this.config.vaultRpId, constraint);

      allowed = candidates;
    }

    const options = await generateAuthenticationOptions({
      rpID: this.config.vaultRpId,
      userVerification: 'required',
      ...(allowed && { allowCredentials: allowed.map(({ credentialId }) => ({ id: credentialId })) }),
    });
    const challengeId = await this.challenges.issue(
      sid,
      constraint?.intent ? 'combined-step-up' : 'combined-authentication',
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
    { intent }: { intent?: string } = {},
  ) {
    const pending = await this.challenges.consume(
      sid,
      challengeId,
      intent ? 'combined-step-up' : 'combined-authentication',
      intent ? passkeyHash(intent) : undefined,
    );

    if (!intent && pending.binding && pending.binding !== response.id) {
      throw new HttpError(400, 'passkey_invalid');
    }

    const rpId = this.config.vaultRpId;

    requireTopLevel(response.response.clientDataJSON);

    const candidate = await requireAssertionCandidate(this.database, response.id, pending.subjectId);

    return this.database.transaction(async (tx) => {
      const [identity] = await tx.select().from(users).where(eq(users.id, candidate.userId)).for('update');

      await lockSession(tx, sid);

      const [credential] = await tx
        .select()
        .from(credentials)
        .where(and(eq(credentials.credentialId, response.id), isNull(credentials.revokedAt)))
        .for('update');

      if (credential?.rpId !== rpId) {
        throw new HttpError(400, 'passkey_invalid');
      }

      requireUserHandle(response.response.userHandle, credential.userId, !pending.subjectId);
      const info = await verifyPasskeyAssertion(
        response,
        credential,
        this.config.origin,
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

      return principal(identity, 'passkey', credential.id);
    });
  }

  async list(user: Express.User) {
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
      .where(this.activeForRp(user.id));

    return result.map(({ aaguid, ...credential }) => ({
      ...credential,
      createdAt: credential.createdAt.toISOString(),
      lastUsedAt: credential.lastUsedAt?.toISOString() ?? null,
      providerName: passkeyProviderName(aaguid),
    }));
  }

  async vaultCredentialIds(user: Express.User): Promise<string[]> {
    const rows = await this.vaultCredentials(user.id);

    return rows.map(({ credentialId }) => credentialId);
  }

  async rename(sid: string, user: Express.User, id: string, label: string) {
    requireFresh(user, this.config);

    await this.database.transaction(async (tx) => {
      await lockIdentity(tx, sid, user);

      await lockSession(tx, sid);

      const updated = await tx
        .update(credentials)
        .set({ label, labelIsCustom: true, updatedAt: new Date() })
        .where(and(eq(credentials.id, id), this.activeForRp(user.id)))
        .returning({ id: credentials.id });

      if (!updated.length) {
        throw new HttpError(404, 'credential_not_found');
      }
    });
  }

  async revoke(
    sid: string,
    user: Express.User,
    id: string,
    authorization?: ChangeAuthorization,
    productAware?: boolean,
  ) {
    await this.database.transaction(async (tx) => {
      await lockIdentity(tx, sid, user);

      await lockSession(tx, sid);

      const [owned] = await tx
        .select()
        .from(credentials)
        .where(and(eq(credentials.id, id), this.activeForRp(user.id)));

      if (!owned) {
        throw new HttpError(404, 'credential_not_found');
      }

      await requirePersonalVaultBackup(tx, user.id, productAware);

      const [identity] = await tx.select().from(users).where(eq(users.id, user.id));

      await lastMethod(tx, identity, 'passkey', id, Boolean(this.config.googleClientId));

      await this.changeProof.consumeFor(tx, sid, user, { action: 'remove-passkey', target: id }, authorization);

      await tx.update(credentials).set({ revokedAt: new Date(), updatedAt: new Date() }).where(eq(credentials.id, id));

      await this.changeProof.invalidate(tx, user.id);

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
    const options = await generateAuthenticationOptions({
      rpID: this.config.vaultRpId,
      userVerification: 'required',
      allowCredentials: rows.map(({ credentialId }) => ({ id: credentialId })),
    });
    const challengeId = await this.challenges.issue(sid, 'vault-authentication', options.challenge, {
      subjectId: user.id,
    });

    return { challengeId, options };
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
        .where(and(eq(credentials.credentialId, response.id), this.activeForRp(user.id)))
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

      requireBackupEligibility(info.credentialDeviceType, key.backupEligible);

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

  private vaultCredentials(userId: string) {
    return this.database
      .select({ credentialId: credentials.credentialId })
      .from(credentials)
      .where(this.activeForRp(userId));
  }

  private activeForRp(userId: string) {
    return and(
      eq(credentials.userId, userId),
      eq(credentials.rpId, this.config.vaultRpId),
      isNull(credentials.revokedAt),
    );
  }
}
