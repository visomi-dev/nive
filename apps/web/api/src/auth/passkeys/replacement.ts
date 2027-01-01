import { randomUUID } from 'node:crypto';

import { generateAuthenticationOptions, generateRegistrationOptions } from '@simplewebauthn/server';
import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, type MailLocale } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { z } from 'zod';

import { replacementVaults, requireReplacementBackup, type ReplacementPinScope } from '../../db/passkey-removal';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Flows, unavailable, type Flow } from '../shared/flows';
import {
  invalidate,
  lockIdentity,
  lockSession,
  principal,
  requireFullBrowser,
  type Transaction,
} from '../shared/identity';
import { Factors, establishedReplacementFactor } from '../totp/service';

import { PasskeyChallenges, passkeyHash } from './challenges';
import {
  requireBackupEligibility,
  requireTopLevel,
  requireUserHandle,
  credentialWriteFailed,
  verifyPasskeyAssertion,
  verifyPasskeyRegistration,
} from './combined-ceremony';
import type { authenticationResponseSchema, registrationResponseSchema } from './contract';
import { combinedPasskey, requireEmailRecoveryEligibility } from './recovery-eligibility';

const { credentials, sessions, challenges, flows } = authSchema;
const purpose = 'replace_passkey';
const ceremony = 'combined-replacement';
const freshFor = 5 * 60_000;

type State = NonNullable<Flow['data']['replacement']>;
type Assertion = z.output<typeof authenticationResponseSchema>;
type Registration = z.output<typeof registrationResponseSchema>;
type AssertionKey = Parameters<typeof verifyPasskeyAssertion>[1];
type Proof = { kind: 'passkey'; challengeId: string; response: Assertion } | { kind: 'email' | 'totp'; code: string };

export class PasskeyReplacement {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly flows = inject(Flows);
  private readonly factors = inject(Factors);
  private readonly challenges = inject(PasskeyChallenges);

  async start(
    sid: string,
    current: Express.User,
    proof: Exclude<State['proof'], 'recovery'>,
    locale: MailLocale,
    sessionFactor?: string,
  ) {
    requireFullBrowser(current);

    await this.flows.limit('replace-passkey-start', current.id, 5);

    const result = await this.database.transaction(async (tx) => {
      const user = await this.identity(tx, sid, current);
      const old = await this.active(tx, user.id);
      let factor: Awaited<ReturnType<Factors['active']>> | undefined;

      if (proof !== 'passkey') {
        const enrollment = await this.factors.active(tx, user.id);

        factor = enrollment;
      }

      const eligibleTotp = establishedReplacementFactor(factor, sid, sessionFactor);

      if (proof === 'totp' && !eligibleTotp) {
        throw new HttpError(409, 'replacement_totp_unavailable');
      }

      if (proof === 'email' && (!user.passwordHash || eligibleTotp)) {
        throw new HttpError(409, eligibleTotp ? 'replacement_totp_required' : 'replacement_email_unavailable');
      }

      await tx
        .update(flows)
        .set({ consumedAt: new Date() })
        .where(and(eq(flows.sessionId, sid), eq(flows.purpose, purpose), isNull(flows.consumedAt)));

      await tx.delete(challenges).where(and(eq(challenges.sessionId, sid), eq(challenges.purpose, ceremony)));

      const issued = await this.flows.issue(
        tx,
        sid,
        purpose,
        {
          userId: user.id,
          authVersion: user.authVersion,
          email: user.email,
          data: { replacement: { oldId: old.id, proof, factorId: factor?.id, state: 'started' } },
        },
        proof === 'email',
      );
      let assertion: Awaited<ReturnType<PasskeyReplacement['options']>> | undefined;

      if (proof === 'passkey') {
        const options = await this.options(tx, sid, issued.flow, old, 'proof');

        assertion = options;
      }

      return { ...issued, assertion };
    });

    if (proof === 'email') {
      await this.flows.deliver(result.flow, result.code, locale);
    }

    return { operationId: result.flow.id, expiresAt: result.flow.expiresAt.toISOString(), assertion: result.assertion };
  }

  async prove(sid: string, current: Express.User, id: string, proof: Proof, aware?: boolean) {
    requireFullBrowser(current);

    await this.flows.limit('replace-passkey-proof', current.id, 10);

    await this.flows.reserve(sid, id, purpose);

    let hash: string | undefined;

    if (proof.kind === 'passkey') {
      const received = await this.takeChallenge(sid, id, 'proof', proof.challengeId);

      hash = received;
    }

    return this.database.transaction(async (tx) => {
      const { flow, state, user, old } = await this.operation(tx, sid, current, id, 'started');

      if (state.proof !== proof.kind) {
        throw unavailable();
      }

      if (proof.kind === 'passkey') {
        const info = await this.assertion(user.id, old, proof.response, hash!);

        await tx
          .update(credentials)
          .set({ counter: info.newCounter, backupState: info.credentialBackedUp })
          .where(eq(credentials.id, old.id));
      } else if (proof.kind === 'totp') {
        await this.factors.verify(tx, user, proof);
      } else {
        this.flows.code(flow, proof.code);
      }

      const expiresAt = new Date(Math.min(flow.expiresAt.getTime(), Date.now() + freshFor));

      await this.save(tx, flow, { ...state, state: 'proven' }, expiresAt);

      const vaults = await replacementVaults(this.database, tx, user.id, false, aware);

      return { vaults, expiresAt: expiresAt.toISOString() };
    });
  }

  async checklist(sid: string, current: Express.User, id: string, aware?: boolean) {
    return this.database.transaction(async (tx) => {
      const { flow, user } = await this.operation(tx, sid, current, id, 'proven', 'registering', 'staged');
      const vaults = await replacementVaults(this.database, tx, user.id, false, aware);

      return { vaults, expiresAt: flow.expiresAt.toISOString() };
    });
  }

  async resume(sid: string, current: Express.User, id: string) {
    return this.database.transaction(async (tx) => {
      const { flow, state } = await this.operation(tx, sid, current, id, 'proven', 'registering', 'staged');
      const expiresAt = flow.expiresAt.toISOString();

      if (!state.candidate) {
        return { expiresAt };
      }

      const assertion = await this.options(tx, sid, flow, state.candidate, 'commit');

      return { expiresAt, assertion };
    });
  }

  async registrationOptions(
    sid: string,
    current: Express.User,
    id: string,
    pinScopes: ReplacementPinScope[],
    aware?: boolean,
  ) {
    return this.database.transaction(async (tx) => {
      const { flow, state, user, old } = await this.operation(tx, sid, current, id, 'proven', 'registering');

      if (state.proof === 'recovery' && pinScopes.length) {
        throw new AuthHttpError(403, 'permission_denied');
      }

      await requireReplacementBackup(this.database, tx, user.id, pinScopes, aware);

      const options = await generateRegistrationOptions({
        rpID: this.config.vaultRpId,
        rpName: 'Nive',
        userID: Buffer.from(user.id),
        userName: user.email!,
        attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: [{ id: old.credentialId, transports: old.transports }],
      });
      const challengeId = await this.writeChallenge(tx, sid, flow, { step: 'register', value: options.challenge });

      await this.save(tx, flow, { ...state, state: 'registering', pinScopes });

      return { challengeId, options };
    });
  }

  async register(sid: string, current: Express.User, id: string, challengeId: string, response: Registration) {
    this.requireContinuation(current, id);
    const hash = await this.takeChallenge(sid, id, 'register', challengeId);

    requireTopLevel(response.response.clientDataJSON);
    const info = await verifyPasskeyRegistration(response, this.config.origin, this.config.vaultRpId, matches(hash));

    return this.database.transaction(async (tx) => {
      const { flow, state } = await this.operation(tx, sid, current, id, 'registering');
      const [existing] = await tx
        .select({ id: credentials.id })
        .from(credentials)
        .where(eq(credentials.credentialId, info.credential.id));

      if (existing) {
        throw new HttpError(400, 'passkey_invalid');
      }

      const candidate = {
        credentialId: info.credential.id,
        publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
        counter: info.credential.counter,
        transports: info.credential.transports ?? [],
        aaguid: info.aaguid,
        backupEligible: info.credentialDeviceType === 'multiDevice',
        backupState: info.credentialBackedUp,
      };
      const assertion = await this.options(tx, sid, flow, candidate, 'commit');

      await this.save(tx, flow, { ...state, state: 'staged', candidate });

      return assertion;
    });
  }

  async commit(
    sid: string,
    current: Express.User,
    id: string,
    { challengeId, response }: { challengeId: string; response: Assertion },
    aware?: boolean,
  ) {
    this.requireContinuation(current, id);
    const hash = await this.takeChallenge(sid, id, 'commit', challengeId);

    return this.database.transaction(async (tx) => {
      const { flow, state, user, old } = await this.operation(tx, sid, current, id, 'staged');
      const candidate = state.candidate!;
      const info = await this.assertion(user.id, candidate, response, hash);

      const pinScopes = state.proof === 'recovery' ? [] : state.pinScopes!;

      await requireReplacementBackup(this.database, tx, user.id, pinScopes, aware);

      await this.flows.consume(tx, flow);

      const now = new Date();

      await tx.update(credentials).set({ revokedAt: now, updatedAt: now }).where(eq(credentials.id, old.id));

      const [inserted] = await tx
        .insert(credentials)
        .values({
          ...candidate,
          id: randomUUID(),
          userId: user.id,
          purpose: 'combined',
          labelIsCustom: false,
          rpId: this.config.vaultRpId,
          counter: info.newCounter,
          backupState: info.credentialBackedUp,
          lastUsedAt: now,
        })
        .onConflictDoNothing({ target: credentials.credentialId })
        .returning({ id: credentials.id })
        .catch(credentialWriteFailed);

      if (!inserted) {
        throw new HttpError(400, 'passkey_invalid');
      }

      const ownedSessions = tx
        .select({ sid: sessions.sid })
        .from(sessions)
        .where(sql`${sessions.sess}->'passport'->'user'->>'id' = ${user.id}`);

      await tx
        .delete(challenges)
        .where(or(eq(challenges.subjectId, user.id), inArray(challenges.sessionId, ownedSessions)));

      const updated = await invalidate(tx, user.id, sid);

      return principal(updated, 'passkey', inserted.id);
    });
  }

  async cancel(sid: string, current: Express.User, id: string) {
    await this.database.transaction(async (tx) => {
      const { flow } = await this.operation(tx, sid, current, id);

      await this.flows.consume(tx, flow);

      await tx.delete(challenges).where(and(eq(challenges.sessionId, sid), eq(challenges.purpose, ceremony)));
    });
  }

  private async operation(
    tx: Transaction,
    sid: string,
    current: Express.User,
    id: string,
    ...expected: State['state'][]
  ) {
    this.requireContinuation(current, id);
    const user = await this.identity(tx, sid, current);
    const flow = await this.flows.locked(tx, sid, id, purpose);
    const state = flow.data.replacement;

    if (
      !state ||
      (state.proof === 'recovery') !== (current.level === 'passkey-recovery') ||
      flow.userId !== user.id ||
      flow.authVersion !== user.authVersion ||
      flow.email !== user.email ||
      (expected.length > 0 && !expected.includes(state.state))
    ) {
      throw unavailable();
    }

    const old = await this.active(tx, user.id);

    if (old.id !== state.oldId) {
      throw unavailable();
    }

    if (state.proof === 'recovery') {
      await requireEmailRecoveryEligibility(tx, user);
    }

    if (state.proof !== 'passkey') {
      const factor = await this.factors.active(tx, user.id);

      if (factor?.id !== state.factorId || (state.proof === 'email' && !user.passwordHash)) {
        throw unavailable();
      }
    }

    return { user, old, flow, state };
  }

  private async identity(tx: Transaction, sid: string, current: Express.User) {
    const user = await lockIdentity(tx, sid, current);
    const { sess } = await lockSession(tx, sid);
    const stored = (sess as { passport?: { user?: Express.User } }).passport?.user;

    if (
      stored?.id !== current.id ||
      stored.version !== current.version ||
      stored.level !== current.level ||
      (current.level === 'passkey-recovery' && stored.methodId !== current.methodId)
    ) {
      throw new AuthHttpError(401, 'authentication_required');
    }

    return user;
  }

  private requireContinuation(current: Express.User, operationId: string) {
    if (current.level !== 'passkey-recovery') {
      requireFullBrowser(current);

      return;
    }

    if (current.methodId !== operationId) {
      throw unavailable();
    }
  }

  private async active(tx: Transaction, userId: string) {
    const row = await combinedPasskey(tx, userId, this.config.vaultRpId);

    if (!row) {
      throw new HttpError(409, 'replacement_unavailable');
    }

    return row;
  }

  private save(tx: Transaction, flow: Flow, replacement: State, expiresAt = flow.expiresAt) {
    return tx.update(flows).set({ data: { replacement }, expiresAt }).where(eq(flows.id, flow.id));
  }

  private async options(tx: Transaction, sid: string, flow: Flow, key: AssertionKey, step: 'proof' | 'commit') {
    const options = await generateAuthenticationOptions({
      rpID: this.config.vaultRpId,
      userVerification: 'required',
      allowCredentials: [{ id: key.credentialId }],
    });
    const expiresAt = new Date(Math.min(flow.expiresAt.getTime(), Date.now() + this.config.challengeMaxAge));
    const challengeId = await this.writeChallenge(tx, sid, flow, { step, value: options.challenge, expiresAt });

    return { challengeId, options, expiresAt: expiresAt.toISOString() };
  }

  private writeChallenge(
    tx: Transaction,
    sid: string,
    flow: Flow,
    { step, value, expiresAt }: { step: string; value: string; expiresAt?: Date },
  ) {
    return this.challenges.write(tx, sid, ceremony, value, {
      subjectId: flow.userId!,
      binding: `${flow.id}:${step}`,
      expiresAt,
    });
  }

  private async takeChallenge(sid: string, id: string, step: string, challengeId: string) {
    const challenge = await this.challenges.consume(sid, challengeId, ceremony, `${id}:${step}`);

    return challenge.challengeHash;
  }

  private async assertion(userId: string, key: AssertionKey, response: Assertion, hash: string) {
    requireTopLevel(response.response.clientDataJSON);
    requireUserHandle(response.response.userHandle, userId);

    if (response.id !== key.credentialId) {
      throw new HttpError(400, 'passkey_invalid');
    }

    const info = await verifyPasskeyAssertion(response, key, this.config.origin, this.config.vaultRpId, matches(hash));

    requireBackupEligibility(info.credentialDeviceType, key.backupEligible);

    return info;
  }
}

function matches(hash: string) {
  return (value: string) => passkeyHash(value) === hash;
}
