import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, type MailLocale } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';

import type { ChangeAuthorization } from '../change-proof/reference';
import { ChangeProof } from '../change-proof/service';
import { normalizeEmail } from '../email/normalization';
import { AUTH_CONFIG, type AuthConfig } from '../shared/config';
import { Flows, unavailable, type Flow } from '../shared/flows';
import {
  invalidate,
  lastMethod,
  lockEmail,
  lockIdentity,
  lockSession,
  principal,
  requireFull,
  updatedPrincipal,
  type Transaction,
  type User,
} from '../shared/identity';

import { activeGooglePasskeys, lockGoogleSubject } from './account';

const { users, credentials, federatedIdentities, flows } = authSchema;
const googlePurposes = ['google_login', 'google_link', 'google_reauth'];

export type GoogleRedirect = NonNullable<Flow['data']['googleRedirect']>;
export type GoogleNavigation = Omit<GoogleRedirect, 'state' | 'verifier'>;
export type GooglePending = {
  flowId: string;
  expiresAt: string;
} & ({ factor: 'email' } | { factor: 'account'; methods: { password: boolean; passkey: boolean } });

const statePattern = /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.([\w-]{43})$/;

type ProviderIdentity = { issuer: string; subject: string; providerEmail: string };
type Callback = { nonce: string; identity: ProviderIdentity } | { code: string };

export class Google {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly proofs = inject(Flows);
  private readonly changeProof = inject(ChangeProof);

  private readonly redirectUri = new URL('/api/auth/google/callback', this.config.origin).href;
  private readonly client = this.createClient();

  requireEnabled(): string {
    if (!this.config.googleClientId || !this.config.googleClientSecret) {
      throw new HttpError(404, 'google_disabled');
    }

    return this.config.googleClientId;
  }

  async start(
    sid: string,
    intent: 'login' | 'link' | 'reauth',
    current?: Express.User,
    {
      requireEmail = false,
      authorization,
      navigation = { entry: 'sign-in', locale: 'en', returnTo: null },
    }: { requireEmail?: boolean; authorization?: ChangeAuthorization; navigation?: GoogleNavigation } = {},
  ) {
    const clientId = this.requireEnabled();

    if (intent !== 'login') {
      requireFull(current);
    }

    const nonce = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const googleRedirect = { state, verifier, ...navigation };
    const binding = intent === 'login' ? {} : { userId: current!.id, authVersion: current!.version };
    const flow = await (intent === 'link'
      ? this.database.transaction(async (tx) => {
          const proof = await this.changeProof.consumeFor(tx, sid, current, { action: 'link-google' }, authorization);
          const issued = await this.proofs.issue(
            tx,
            sid,
            'google_link',
            {
              userId: proof.userId,
              authVersion: proof.authVersion,
              expiresAt: proof.expiresAt,
              data: { nonce, googleRedirect, changeProofId: proof.id },
            },
            false,
          );

          return issued.flow;
        })
      : this.proofs.create(sid, `google_${intent}`, {
          ...binding,
          data: { nonce, googleRedirect, ...(intent === 'reauth' && requireEmail && { requiredFactor: 'email' }) },
        }));

    const authorizationUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');

    authorizationUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: 'openid email',
      prompt: 'select_account',
      nonce,
      state: `${flow.id}.${state}`,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      hl: navigation.locale,
    }).toString();

    return { authorizationUrl: authorizationUrl.href };
  }

  async claimRedirect(sid: string, value: string, current?: Express.User) {
    this.requireEnabled();
    const match = statePattern.exec(value);

    if (!match) {
      throw unavailable();
    }

    const [, id, state] = match;

    return this.database.transaction(async (tx) => {
      await lockSession(tx, sid);

      const [flow] = await tx
        .select()
        .from(flows)
        .where(and(eq(flows.id, id), eq(flows.sessionId, sid), isNull(flows.consumedAt)))
        .for('update');
      const redirect = flow?.data.googleRedirect;

      if (
        !redirect ||
        !googlePurposes.includes(flow.purpose) ||
        !timingSafeEqual(Buffer.from(redirect.state), Buffer.from(state))
      ) {
        throw unavailable();
      }

      const matchesSession =
        flow.purpose === 'google_login'
          ? !current
          : current?.level === 'full' && flow.userId === current.id && flow.authVersion === current.version;
      const valid = matchesSession && flow.expiresAt.getTime() > Date.now();

      // Remove the state and verifier under the lock before the network request.
      await tx
        .update(flows)
        .set({ data: { ...flow.data, googleRedirect: undefined } })
        .where(eq(flows.id, id));

      return { id, redirect, valid };
    });
  }

  async exchange(
    sid: string,
    claim: Awaited<ReturnType<Google['claimRedirect']>>,
    code: string,
    current?: Express.User,
  ) {
    if (!claim.valid) {
      throw unavailable();
    }

    const { tokens } = await this.client.getToken({
      code,
      codeVerifier: claim.redirect.verifier,
      redirect_uri: this.redirectUri,
    });

    if (!tokens.id_token) {
      throw unavailable();
    }

    return this.complete(sid, claim.id, tokens.id_token, claim.redirect.locale, current);
  }

  async complete(sid: string, id: string, idToken: string, locale: MailLocale, current?: Express.User) {
    const audience = this.requireEnabled();
    const reserved = await this.proofs.reserveContinuation(sid, id);

    if (!googlePurposes.includes(reserved.purpose) || !reserved.data.nonce || reserved.data.googleRedirect) {
      throw unavailable();
    }

    const payload = await this.verifyToken(idToken, audience, reserved.data.nonce);
    const { sub: subject } = payload;
    const email = normalizeEmail(payload.email);
    const authoritative = email.endsWith('@gmail.com') || Boolean(payload.hd);
    const identity = { issuer: 'https://accounts.google.com', subject, providerEmail: email };

    if (authoritative && reserved.data.requiredFactor !== 'email') {
      return this.finish(sid, reserved, { nonce: reserved.data.nonce, identity }, current);
    }

    const pending = await this.database.transaction(async (tx) => {
      if (reserved.purpose === 'google_link') {
        await this.validateLink(tx, sid, current, reserved);
      }

      const flow = await this.proofs.locked(tx, sid, id, reserved.purpose);

      if (flow.data.nonce !== reserved.data.nonce) {
        throw unavailable();
      }

      await this.proofs.consume(tx, flow);

      return this.proofs.issue(
        tx,
        sid,
        flow.purpose,
        {
          userId: flow.userId,
          authVersion: flow.authVersion,
          email,
          data: { ...identity, changeProofId: flow.data.changeProofId },
          ...(flow.purpose === 'google_link' && { expiresAt: flow.expiresAt }),
        },
        true,
      );
    });

    await this.proofs.deliver(pending.flow, pending.code, locale);

    return { pending: { flowId: pending.flow.id, expiresAt: pending.flow.expiresAt, factor: 'email' as const } };
  }

  async emailComplete(sid: string, id: string, code: string, current?: Express.User) {
    const flow = await this.proofs.reserveContinuation(sid, id);

    this.proofs.code(flow, code);

    return this.finish(sid, flow, { code }, current);
  }

  async unlink(sid: string, current: Express.User, identityId: string, authorization?: ChangeAuthorization) {
    requireFull(current);

    return this.database.transaction(async (tx) => {
      const user = await lockIdentity(tx, sid, current);
      const [identity] = await tx
        .select()
        .from(federatedIdentities)
        .where(
          and(
            eq(federatedIdentities.id, identityId),
            eq(federatedIdentities.userId, user.id),
            isNull(federatedIdentities.revokedAt),
          ),
        );

      if (!identity) {
        throw new HttpError(404, 'identity_not_found');
      }

      await lastMethod(tx, user, 'google', identityId, Boolean(this.config.googleClientId));

      await this.changeProof.consumeFor(
        tx,
        sid,
        current,
        { action: 'unlink-google', target: identityId },
        authorization,
      );

      await tx.update(federatedIdentities).set({ revokedAt: new Date() }).where(eq(federatedIdentities.id, identityId));

      const updated = await invalidate(tx, user.id, sid);

      return current.method === 'google' && current.methodId === identityId ? null : updatedPrincipal(updated, current);
    });
  }

  private createClient(): OAuth2Client {
    const client = new OAuth2Client({
      clientId: this.config.googleClientId,
      clientSecret: this.config.googleClientSecret,
      redirectUri: this.redirectUri,
      transporterOptions: { timeout: 5000 },
    });

    // The SDK supplies a per-request retry policy for the token exchange.
    client.transporter.interceptors.request.add({
      resolved: async (options) => ({ ...options, retry: false, retryConfig: { retry: 0 } }),
    });

    return client;
  }

  private async verifyToken(idToken: string, audience: string, nonce: string) {
    let payload: TokenPayload | undefined;

    try {
      const ticket = await this.client.verifyIdToken({ idToken, audience });

      payload = ticket.getPayload();
    } catch {
      throw new AuthHttpError(401, 'google_token_invalid');
    }

    if (
      !payload ||
      !['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss) ||
      payload.nonce !== nonce ||
      !payload.sub ||
      !payload.email ||
      payload.email_verified !== true ||
      !payload.exp ||
      payload.exp * 1000 <= Date.now()
    ) {
      throw new AuthHttpError(401, 'google_token_invalid');
    }

    return payload;
  }

  private async validateLink(tx: Transaction, sid: string, current: Express.User | undefined, flow: Flow) {
    const active = requireFull(current);

    await this.changeProof.continuation(tx, sid, active, { action: 'link-google' }, flow.data.changeProofId!);
  }

  private checkCallback(flow: Flow, callback: Callback) {
    if (flow.data.googleAccount) {
      throw unavailable();
    }

    if ('code' in callback) {
      this.proofs.code(flow, callback.code);
    } else if (flow.data.nonce !== callback.nonce || flow.codeHash) {
      throw unavailable();
    }
  }

  private async finish(sid: string, candidate: Flow, callback: Callback, current?: Express.User) {
    const { issuer, subject, providerEmail: email } = 'identity' in callback ? callback.identity : candidate.data;

    if (!subject || !issuer || !email || !googlePurposes.includes(candidate.purpose)) {
      throw unavailable();
    }

    // Email lock precedes every identity lock, including local email verification.
    return this.database.transaction(async (tx) => {
      // A provider subject can race across sessions with different provider emails.
      await lockGoogleSubject(tx, issuer, subject);

      await lockEmail(tx, email);

      let [linked] = await tx
        .select()
        .from(federatedIdentities)
        .where(and(eq(federatedIdentities.issuer, issuer), eq(federatedIdentities.subject, subject)));
      let user: User | undefined;

      if (candidate.purpose === 'google_login') {
        const loginUser = await googleLoginUser(tx, email, linked);

        user = loginUser;
      } else {
        const active = requireFull(current);

        if (candidate.purpose === 'google_link') {
          await this.validateLink(tx, sid, active, candidate);
        }

        const activeUser = await lockIdentity(tx, sid, active);

        requireMatchingIdentity(candidate, activeUser, linked);
        user = activeUser;
      }

      const flow = await this.proofs.locked(tx, sid, candidate.id, candidate.purpose);

      this.checkCallback(flow, callback);

      if (flow.purpose === 'google_login' && !linked && user?.emailVerifiedAt) {
        const keys = await activeGooglePasskeys(tx, user.id, this.config.vaultRpId);

        await this.proofs.consume(tx, flow);

        const { flow: pending } = await this.proofs.issue(
          tx,
          sid,
          'google_login',
          {
            userId: user.id,
            authVersion: user.authVersion,
            email,
            expiresAt: new Date(Date.now() + Math.min(this.config.flowMaxAge, 300_000)),
            data: { issuer, subject, googleAccount: {} },
          },
          false,
        );

        return {
          pending: {
            factor: 'account' as const,
            flowId: pending.id,
            expiresAt: pending.expiresAt,
            methods: { passkey: keys.length > 0, password: Boolean(user.passwordHash) },
          },
        };
      }

      if (!user) {
        const result5 = await tx
          .insert(users)
          .values({ id: randomUUID(), email, emailVerifiedAt: new Date() })
          .returning();

        [user] = result5;
      } else if (!user.emailVerifiedAt) {
        // A Google owner must not inherit access planted by an unverified signup.
        await tx.update(credentials).set({ revokedAt: new Date() }).where(eq(credentials.userId, user.id));

        await tx
          .update(users)
          .set({ email, emailVerifiedAt: new Date(), passwordHash: null })
          .where(eq(users.id, user.id));

        const result6 = await invalidate(tx, user.id);

        user = result6;
      }

      const changed = !linked || Boolean(linked.revokedAt);

      if (candidate.purpose === 'google_link' && changed) {
        await this.changeProof.invalidate(tx, user.id);
      }

      if (!linked) {
        const result7 = await tx
          .insert(federatedIdentities)
          .values({ id: randomUUID(), userId: user.id, issuer, subject })
          .returning();

        [linked] = result7;
      } else if (linked.revokedAt) {
        await tx.update(federatedIdentities).set({ revokedAt: null }).where(eq(federatedIdentities.id, linked.id));
      }

      // Invalidating an unverified identity also consumes its old flows; this login flow is still anonymous.
      await this.proofs.consume(tx, flow);

      return {
        user: {
          ...principal(user, 'google', linked.id),
          ...('code' in callback && { secondFactor: 'email' as const }),
        },
      };
    });
  }
}

async function googleLoginUser(
  tx: Transaction,
  email: string,
  linked: typeof federatedIdentities.$inferSelect | undefined,
) {
  let user: User | undefined;

  if (linked) {
    // A revoked link never becomes anonymous account-merge authority.
    if (linked.revokedAt) {
      throw new HttpError(409, 'google_link_required');
    }

    const [found] = await tx.select().from(users).where(eq(users.id, linked.userId)).for('update');

    user = found;
  } else {
    const [found] = await tx
      .select()
      .from(users)
      .where(and(eq(users.email, email), isNotNull(users.emailVerifiedAt)))
      .for('update');

    user = found;

    if (!user) {
      const [unverified] = await tx
        .select()
        .from(users)
        .where(and(eq(users.email, email), isNull(users.emailVerifiedAt)))
        .orderBy(users.createdAt)
        .for('update');

      user = unverified;
    }
  }

  return user;
}

function requireMatchingIdentity(
  candidate: Flow,
  user: User,
  linked: typeof federatedIdentities.$inferSelect | undefined,
) {
  if (
    candidate.userId !== user.id ||
    candidate.authVersion !== user.authVersion ||
    (linked && linked.userId !== user.id)
  ) {
    throw new HttpError(409, 'google_identity_in_use');
  }

  if (candidate.purpose === 'google_reauth' && (!linked || linked.revokedAt)) {
    throw unavailable();
  }
}
