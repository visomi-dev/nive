import { randomBytes, randomUUID } from 'node:crypto';

import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, type MailLocale } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { changeProofCeremony, PasskeyChallenges, passkeyHash } from '../passkeys/challenges';
import {
  requireBackupEligibility,
  requireTopLevel,
  requireUserHandle,
  verifyPasskeyAssertion,
} from '../passkeys/combined-ceremony';
import { verifyPassword } from '../password/crypto';
import { Passwords } from '../password/service';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Flows, unavailable, type Flow } from '../shared/flows';
import { lockEmail, lockSession, principal, type Principal, type Transaction, type User } from '../shared/identity';
import { digest, matches } from '../shared/secrets';
import type { Factor } from '../totp/service';

import type { GoogleAccountBody } from './contract';

const { users, credentials, flows, federatedIdentities } = authSchema;
const purpose = 'google_login';
const expired = () => new HttpError(400, 'google_confirmation_expired');

type AccountReference = Flow & {
  email: string;
  userId: string;
  data: Flow['data'] & {
    issuer: string;
    subject: string;
    googleAccount: NonNullable<Flow['data']['googleAccount']>;
  };
};
type VaultInput = GoogleAccountBody<'passkeyOptions'>;
type Establish = (tx: Transaction, user: Principal) => Promise<() => void>;

export function lockGoogleSubject(tx: Transaction, issuer: string, subject: string) {
  return tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${issuer}:${subject}`}, 1))`);
}

export function activeGooglePasskeys(tx: Transaction, userId: string, rpId: string, credentialId?: string) {
  return tx
    .select()
    .from(credentials)
    .where(
      and(
        eq(credentials.userId, userId),
        eq(credentials.rpId, rpId),
        isNull(credentials.revokedAt),
        credentialId ? eq(credentials.id, credentialId) : undefined,
      ),
    );
}

export class GoogleAccountConfirmation {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly flows = inject(Flows);
  private readonly passwords = inject(Passwords);
  private readonly challenges = inject(PasskeyChallenges);

  async cancel(sid: string, flowId: string) {
    await this.database.transaction(async (tx) => {
      const flow = await this.locked(tx, sid, flowId);

      await this.flows.consume(tx, flow, expired);
    });
  }

  async passwordStart(sid: string, flowId: string, password: string, locale: MailLocale) {
    const reference = await this.reference(flowId, sid);

    await this.flows.limit('password-login', reference.email);

    await this.flows.reserve(sid, flowId, purpose);

    const [candidate] = await this.database.select().from(users).where(eq(users.id, reference.userId));
    const valid = await verifyPassword(password, candidate?.passwordHash ?? '');

    if (!valid || !candidate?.passwordHash) {
      throw new AuthHttpError(401, 'credentials_invalid');
    }

    const { flow, code } = await this.database.transaction(async (tx) => {
      const { user, flow: account } = await this.lockAccount(tx, reference);

      if (user.passwordHash !== candidate.passwordHash) {
        throw expired();
      }

      const enrollment = await this.passwords.factors.active(tx, user.id);

      return this.flows.issue(
        tx,
        sid,
        'password_login',
        {
          userId: user.id,
          authVersion: user.authVersion,
          email: account.email,
          expiresAt: account.expiresAt,
          data: {
            method: 'password',
            requiredFactor: enrollment ? 'totp' : 'email',
            factorId: enrollment?.id,
            googleAccountId: account.id,
          },
        },
        !enrollment,
      );
    });

    if (flow.codeHash) {
      await this.flows.deliver(flow, code, locale);
    }

    return { flowId: flow.id, expiresAt: flow.expiresAt, factor: flow.data.requiredFactor! };
  }

  async passwordVerify(sid: string, flowId: string, factor: Factor, establish: Establish) {
    const reserved = await this.flows.reserve(sid, flowId, 'password_login');

    if (!reserved.data.googleAccountId) {
      throw unavailable();
    }

    const reference = await this.reference(reserved.data.googleAccountId, sid);

    return this.database.transaction(async (tx) => {
      const { user, flow } = await this.lockAccount(tx, reference);
      const child = await this.flows.locked(tx, sid, flowId, 'password_login');

      if (
        !user.passwordHash ||
        child.data.googleAccountId !== flow.id ||
        child.userId !== user.id ||
        child.authVersion !== user.authVersion ||
        child.email !== user.email
      ) {
        throw expired();
      }

      await this.passwords.verifyLoginFactor(tx, user, child, factor);

      await this.flows.consume(tx, child);

      return this.link(tx, flow, user, establish, factor.kind);
    });
  }

  async passkeyStart(sid: string, { flowId, verifier }: GoogleAccountBody<'passkeyStart'>) {
    const reference = await this.reference(flowId, sid);

    await this.flows.limit('google-account-passkey', reference.userId);

    const secret = randomBytes(32).toString('base64url');

    await this.database.transaction(async (tx) => {
      const { user, flow } = await this.lockAccount(tx, reference);
      const keys = await activeGooglePasskeys(tx, user.id, this.config.vaultRpId);

      if (!keys.length || flow.attempts >= 5) {
        throw expired();
      }

      await this.updatePasskey(tx, flow, {
        launch: {
          digest: this.secret(flow.id, 'launch', secret),
          verifier: this.secret(flow.id, 'verifier', verifier),
        },
      });
    });

    return { launchRef: `${flowId}.${secret}` };
  }

  async passkeyOptions(sid: string, input: VaultInput) {
    const reference = await this.reference('launchRef' in input ? input.launchRef.split('.')[0] : input.operationId);

    this.checkVaultBinding(sid, reference, input);

    await this.flows.limit('google-account-options', reference.userId);

    return this.database.transaction(async (tx) => {
      const { flow, user } = await this.vaultAccount(tx, sid, reference, input);

      if (flow.attempts >= 5) {
        throw expired();
      }

      const keys = await activeGooglePasskeys(tx, user.id, this.config.vaultRpId);

      if (!keys.length) {
        throw expired();
      }

      const options = await generateAuthenticationOptions({
        rpID: this.config.vaultRpId,
        userVerification: 'required',
        allowCredentials: keys.map((key) => ({ id: key.credentialId })),
      });
      const expiresAt = new Date(Math.min(flow.expiresAt.getTime(), Date.now() + this.config.challengeMaxAge));
      const challengeId = await this.challenges.write(tx, sid, changeProofCeremony, options.challenge, {
        subjectId: user.id,
        binding: flow.id,
        expiresAt,
      });

      await this.updatePasskey(tx, flow, { ...flow.data.googleAccount, vaultSid: sid });

      return { operationId: flow.id, challengeId, options };
    });
  }

  async passkeyAssert(sid: string, { operationId, challengeId, response }: GoogleAccountBody<'passkeyAssert'>) {
    const reference = await this.reference(operationId);

    this.checkVaultBinding(sid, reference, { operationId });

    await this.flows.limit('google-account-assert', reference.userId);

    const result = await this.database.transaction(async (tx) => {
      const { flow, user } = await this.vaultAccount(tx, sid, reference, { operationId });
      const challenge = await this.challenges.remove(tx, sid, challengeId, changeProofCeremony, flow.id);

      await this.flows.reserve(flow.sessionId, flow.id, purpose, tx);

      const keys = await activeGooglePasskeys(tx, user.id, this.config.vaultRpId);
      const key = keys.find((item) => item.credentialId === response.id);
      let checked: Awaited<ReturnType<typeof verifyPasskeyAssertion>>;

      try {
        if (!key || challenge.subjectId !== user.id) {
          throw unavailable();
        }

        requireTopLevel(response.response.clientDataJSON);
        requireUserHandle(response.response.userHandle, user.id);
        const verified = await verifyPasskeyAssertion(
          response,
          key,
          this.config.origin,
          this.config.vaultRpId,
          (value) => passkeyHash(value) === challenge.challengeHash,
        );

        requireBackupEligibility(verified.credentialDeviceType, key.backupEligible);
        checked = verified;
      } catch {
        // A failed assertion still spends the WebAuthn challenge and one account attempt.
        return new HttpError(400, 'passkey_invalid');
      }

      await tx
        .update(credentials)
        .set({ counter: checked.newCounter, backupState: checked.credentialBackedUp })
        .where(eq(credentials.id, key.id));

      const completion = randomBytes(32).toString('base64url');

      await this.updatePasskey(tx, flow, {
        ...flow.data.googleAccount,
        completion: {
          digest: this.secret(flow.id, 'completion', completion),
          credentialId: key.id,
          expiresAt: Math.min(flow.expiresAt.getTime(), Date.now() + 60_000),
        },
      });

      return { completion };
    });

    if (HttpError.is(result)) {
      throw result;
    }

    return result;
  }

  async passkeyComplete(
    sid: string,
    { flowId, verifier, completion }: GoogleAccountBody<'passkeyComplete'>,
    establish: Establish,
  ) {
    const reference = await this.reference(flowId, sid);

    await this.flows.limit('google-account-complete', reference.userId);

    return this.database.transaction(async (tx) => {
      const { flow, user } = await this.lockAccount(tx, reference);
      const { completion: proof, launch } = flow.data.googleAccount;

      if (!proof || !launch || proof.expiresAt <= Date.now()) {
        throw expired();
      }

      if (
        !matches(this.secret(flow.id, 'verifier', verifier), launch.verifier) ||
        !matches(this.secret(flow.id, 'completion', completion), proof.digest)
      ) {
        throw unavailable();
      }

      const [key] = await activeGooglePasskeys(tx, user.id, this.config.vaultRpId, proof.credentialId);

      if (!key) {
        throw expired();
      }

      return this.link(tx, flow, user, establish);
    });
  }

  private async reference(id: string, sid?: string) {
    const [flow] = await this.database
      .select()
      .from(flows)
      .where(and(eq(flows.id, id), eq(flows.purpose, purpose), sid ? eq(flows.sessionId, sid) : undefined));

    return accountReference(flow);
  }

  private async locked(tx: Transaction, sid: string, id: string) {
    const flow = await this.flows.locked(tx, sid, id, purpose, expired);

    return accountReference(flow);
  }

  private async lockAccount(tx: Transaction, reference: AccountReference) {
    const { issuer, subject } = reference.data;

    await lockGoogleSubject(tx, issuer, subject);

    await lockEmail(tx, reference.email);

    const [user] = await tx.select().from(users).where(eq(users.id, reference.userId)).for('update');
    const flow = await this.locked(tx, reference.sessionId, reference.id);
    const [linked] = await tx
      .select({ id: federatedIdentities.id })
      .from(federatedIdentities)
      .where(and(eq(federatedIdentities.issuer, issuer), eq(federatedIdentities.subject, subject)));

    if (
      linked ||
      !user?.emailVerifiedAt ||
      user.email !== flow.email ||
      user.authVersion !== flow.authVersion ||
      flow.userId !== user.id ||
      flow.data.issuer !== issuer ||
      flow.data.subject !== subject
    ) {
      throw expired();
    }

    return { user, flow };
  }

  private async vaultAccount(tx: Transaction, sid: string, reference: AccountReference, input: VaultInput) {
    const { user, flow } = await this.lockAccount(tx, reference);

    this.checkVaultBinding(sid, flow, input);
    const { sess } = await lockSession(tx, sid);
    const signedInUser = (sess as { passport?: { user?: Express.User } }).passport?.user;

    if (signedInUser && signedInUser.id !== user.id) {
      throw expired();
    }

    return { flow, user };
  }

  private checkVaultBinding(sid: string, flow: AccountReference, input: VaultInput) {
    const { launch, vaultSid, completion } = flow.data.googleAccount;

    if (!launch || completion || (vaultSid && vaultSid !== sid)) {
      throw expired();
    }

    if ('launchRef' in input) {
      const secret = input.launchRef.split('.')[1];

      if (vaultSid || !matches(this.secret(flow.id, 'launch', secret), launch.digest)) {
        throw expired();
      }
    } else if (vaultSid !== sid) {
      throw expired();
    }
  }

  private updatePasskey(
    tx: Transaction,
    flow: AccountReference,
    googleAccount: AccountReference['data']['googleAccount'],
  ) {
    return tx
      .update(flows)
      .set({ data: { ...flow.data, googleAccount } })
      .where(eq(flows.id, flow.id));
  }

  private secret(flowId: string, use: 'launch' | 'verifier' | 'completion', secret: string) {
    return digest(this.config.secret, `google-account-${use}:${flowId}`, secret);
  }

  private async link(
    tx: Transaction,
    flow: AccountReference,
    user: User,
    establish: Establish,
    secondFactor?: Principal['secondFactor'],
  ) {
    const { issuer, subject } = flow.data;
    const id = randomUUID();

    await this.flows.consume(tx, flow, expired);

    await tx.insert(federatedIdentities).values({ id, userId: user.id, issuer, subject });

    return establish(tx, { ...principal(user, 'google', id), secondFactor });
  }
}

function accountReference(flow: Flow | undefined): AccountReference {
  if (
    !flow?.userId ||
    !flow.email ||
    !flow.data.issuer ||
    !flow.data.subject ||
    !flow.data.googleAccount ||
    flow.consumedAt ||
    flow.expiresAt.getTime() <= Date.now()
  ) {
    throw expired();
  }

  return flow as AccountReference;
}
