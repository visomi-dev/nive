import { randomBytes, randomUUID } from 'node:crypto';

import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { authSchema, DATABASE, type Database } from '@visomi-stack/backend-db';
import { inject, type MailLocale } from '@visomi-stack/backend-shared';
import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';

import { changeProofCeremony, PasskeyChallenges, passkeyHash } from '../passkeys/challenges';
import {
  requireBackupEligibility,
  requireTopLevel,
  requireUserHandle,
  verifyPasskeyAssertion,
} from '../passkeys/combined-ceremony';
import { combinedPasskey, linkedGoogle } from '../passkeys/recovery-eligibility';
import { AUTH_CONFIG, freshMaxAge, type AuthConfig } from '../shared/config';
import { Flows, unavailable, type Flow } from '../shared/flows';
import {
  activeMethod,
  lockSession,
  requireFullBrowser,
  validPrincipal,
  type Transaction,
  type User,
} from '../shared/identity';
import { digest, matches } from '../shared/secrets';
import { activeTotp, establishedReplacementFactor, verifyTotp } from '../totp/factor';

import { changeProofRequired as required, type ChangeAuthorization } from './reference';
import {
  changeProofMethod,
  changeSettings,
  changeTarget,
  type ChangeIntent,
  type ChangeProofBody,
  type ChangeProofStarted,
} from './contract';
import { proofSource } from './source';

const { credentials, flows, users } = authSchema;
const purpose = 'account_change';

type State = NonNullable<Flow['data']['changeProof']>;
type Ref = ChangeProofBody<'cancel'>;
type Browser = { sid: string; origin: string; current?: Express.User };

export class ChangeProof {
  private readonly database = inject<Database>(DATABASE);
  private readonly config = inject<AuthConfig>(AUTH_CONFIG);
  private readonly flows = inject(Flows);
  private readonly challenges = inject(PasskeyChallenges);

  async methods(browser: Browser, intent: ChangeIntent) {
    const { id, version } = requireFullBrowser(browser.current);

    if (browser.origin !== this.sourceOrigin(intent.action)) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    return this.database.transaction(async (tx) => {
      const identity = await this.live(tx, browser.sid, id, version);
      const methods: State['method'][] = [];
      let waitingForAuthenticator = false;

      for (const method of changeProofMethod.options) {
        const result = await proofSource(tx, this.config, identity, method, intent.action);

        if (result.source) {
          methods.push(method);
        }

        waitingForAuthenticator ||= result.waiting === true;
      }

      const enrollment = await activeTotp(tx, id);
      const linked = await linkedGoogle(tx, id);
      const recoverPasskey =
        methods.includes('passkey') &&
        !identity.user.passwordHash &&
        !linked &&
        (!enrollment || establishedReplacementFactor(enrollment, browser.sid));

      return { methods, waitingForAuthenticator, recoverPasskey };
    });
  }

  async start(
    browser: Browser,
    { intent, method, verifier }: ChangeProofBody<'start'>,
    locale: MailLocale,
  ): Promise<ChangeProofStarted> {
    const { sid, origin } = browser;
    const { id, version } = requireFullBrowser(browser.current);

    if (origin !== this.sourceOrigin(intent.action)) {
      throw new AuthHttpError(403, 'permission_denied');
    }

    await this.flows.limit('change-proof-start', id, 5);

    const launchRef = method === 'passkey' ? randomUUID() : undefined;
    const verifierHash = digest(this.config.secret, purpose, verifier);
    const target = changeTarget(intent);
    const { flow, code } = await this.database.transaction(async (tx) => {
      const identity = await this.live(tx, sid, id, version);
      const { source } = await proofSource(tx, this.config, identity, method, intent.action);

      if (!source) {
        throw required();
      }

      // A restart supersedes the same operation in the originating tab.
      await tx
        .update(flows)
        .set({ consumedAt: new Date() })
        .where(
          and(
            eq(flows.sessionId, sid),
            eq(flows.purpose, purpose),
            isNull(flows.consumedAt),
            sql`${flows.data}->'changeProof' @> ${JSON.stringify({ origin, action: intent.action, target, verifierHash })}::jsonb`,
          ),
        );

      const state: State = { origin, locale, action: intent.action, target, verifierHash, method, source };

      if (launchRef) {
        state.launch = {
          digest: digest(this.config.secret, 'change-proof-launch', launchRef),
          expiresAt: Date.now() + 60_000,
        };
      }

      return this.flows.issue(
        tx,
        sid,
        purpose,
        {
          userId: id,
          authVersion: version,
          email: method === 'email' ? identity.user.email : null,
          data: { changeProof: state },
        },
        method === 'email',
      );
    });

    if (method === 'email') {
      await this.flows.deliver(flow, code, locale);
    }

    const result = { operationId: flow.id, expiresAt: flow.expiresAt.toISOString() };

    if (!launchRef) {
      return result;
    }

    const reference = `${flow.id}.${launchRef}`;

    if (origin === this.config.origin) {
      return { ...result, launchRef: reference };
    }

    return { ...result, launchUrl: `${this.config.origin}/${locale}/vault/change-proof#${reference}` };
  }

  async verify(browser: Browser, { code, completion, ...ref }: ChangeProofBody<'verify'>) {
    await this.flows.limit('change-proof-verify', requireFullBrowser(browser.current).id, 10);

    const result = await this.database.transaction(async (tx) => {
      const { flow, state, identity } = await this.sourceOperation(tx, browser, ref);

      await this.recheck(tx, flow, state, identity);

      if (completion) {
        return this.complete(tx, flow, state, completion);
      }

      if (!code) {
        if (!state.proven) {
          throw required();
        }

        return { expiresAt: flow.expiresAt.toISOString() };
      }

      if (state.proven || state.method === 'passkey') {
        throw required();
      }

      await this.flows.reserve(flow.sessionId, flow.id, purpose, tx);

      try {
        if (state.method === 'totp') {
          const enrollment = await activeTotp(tx, identity.user.id);

          await verifyTotp(tx, enrollment, this.config.totpKey!, code);
        } else {
          this.flows.code(flow, code);
        }
      } catch (error) {
        if (HttpError.is(error) && error.code === 'verification_failed') {
          return error;
        }

        throw error;
      }

      return this.prove(tx, flow, state);
    });

    if (HttpError.is(result)) {
      throw result;
    }

    return result;
  }

  async cancel(browser: Browser, ref: Ref) {
    await this.database.transaction(async (tx) => {
      const { flow } = await this.sourceOperation(tx, browser, ref);

      await this.flows.consume(tx, flow, required);
    });
  }

  async authorize(tx: Transaction, browser: Browser, intent: ChangeIntent, ref?: Ref) {
    if (!ref) {
      throw required();
    }

    const { flow, state, identity } = await this.sourceOperation(tx, browser, ref);

    if (!state.proven || state.action !== intent.action || state.target !== changeTarget(intent)) {
      throw required();
    }

    await this.recheck(tx, flow, state, identity);

    return flow;
  }

  async consume(tx: Transaction, browser: Browser, intent: ChangeIntent, ref?: Ref) {
    const flow = await this.authorize(tx, browser, intent, ref);

    await this.flows.consume(tx, flow, required);

    return flow;
  }

  consumeFor(
    tx: Transaction,
    sid: string,
    current: Express.User | undefined,
    intent: ChangeIntent,
    authorization?: ChangeAuthorization,
  ) {
    return this.consume(tx, { sid, current, origin: authorization?.origin ?? '' }, intent, authorization?.proof);
  }

  async continuation(tx: Transaction, sid: string, current: Express.User, intent: ChangeIntent, id: string) {
    const { id: userId, version } = requireFullBrowser(current);
    const identity = await this.live(tx, sid, userId, version);
    const [flow] = await tx
      .select()
      .from(flows)
      .where(
        and(
          eq(flows.id, id),
          eq(flows.purpose, purpose),
          eq(flows.sessionId, sid),
          eq(flows.userId, userId),
          eq(flows.authVersion, version),
          isNotNull(flows.consumedAt),
          gt(flows.expiresAt, new Date()),
        ),
      );
    const state = flow?.data.changeProof;

    if (!state?.proven || state.action !== intent.action || state.target !== changeTarget(intent)) {
      throw required();
    }

    await this.recheck(tx, flow, state, identity);

    return flow;
  }

  async invalidate(tx: Transaction, userId: string) {
    // This also retires consumed proofs carried by pending continuations.
    await tx
      .update(flows)
      .set({ data: {} })
      .where(and(eq(flows.userId, userId), eq(flows.purpose, purpose), gt(flows.expiresAt, new Date())));
  }

  async launch(sid: string, { launchRef }: ChangeProofBody<'launch'>) {
    const reference = await this.vaultReference(sid, { launchRef });

    return this.database.transaction(async (tx) => {
      const { flow, state } = await this.vaultOperation(tx, sid, reference, { launchRef });

      const kind = state.action === 'approve-device' ? state.target.split(':', 1)[0] : undefined;

      return { operationId: flow.id, action: state.action, kind, returnTo: this.returnTo(state) };
    });
  }

  async options(sid: string, input: ChangeProofBody<'options'>) {
    const reference = await this.vaultReference(sid, input);

    await this.flows.limit('change-proof-options', reference.userId, 10);

    return this.database.transaction(async (tx) => {
      const { flow, state, key } = await this.vaultOperation(tx, sid, reference, input);
      const options = await generateAuthenticationOptions({
        rpID: this.config.vaultRpId,
        userVerification: 'required',
        allowCredentials: [{ id: key.credentialId }],
      });
      const expiresAt = new Date(Math.min(flow.expiresAt.getTime(), Date.now() + this.config.challengeMaxAge));
      const challengeId = await this.challenges.write(tx, sid, changeProofCeremony, options.challenge, {
        subjectId: flow.userId!,
        binding: flow.id,
        expiresAt,
      });

      await tx
        .update(flows)
        .set({ data: { changeProof: { ...state, launch: undefined, vaultSid: sid } } })
        .where(eq(flows.id, flow.id));

      return { operationId: flow.id, challengeId, options, expiresAt: expiresAt.toISOString() };
    });
  }

  async assertion(sid: string, input: ChangeProofBody<'assertion'>) {
    const reference = await this.vaultReference(sid, input);

    await this.flows.limit('change-proof-verify', reference.userId, 10);

    const result = await this.database.transaction(async (tx) => {
      const { flow, state, key } = await this.vaultOperation(tx, sid, reference, input);
      const challenge = await this.challenges.remove(tx, sid, input.challengeId, changeProofCeremony, flow.id);

      await this.flows.reserve(flow.sessionId, flow.id, purpose, tx);

      const { response } = input;
      let verified: Awaited<ReturnType<typeof verifyPasskeyAssertion>>;

      try {
        requireTopLevel(response.response.clientDataJSON);
        requireUserHandle(response.response.userHandle, reference.userId);

        if (response.id !== key.credentialId) {
          throw new HttpError(400, 'passkey_invalid');
        }

        const info = await verifyPasskeyAssertion(
          response,
          key,
          this.config.origin,
          this.config.vaultRpId,
          (value) => passkeyHash(value) === challenge.challengeHash,
        );

        requireBackupEligibility(info.credentialDeviceType, key.backupEligible);
        verified = info;
      } catch {
        // Commit the spent challenge and attempt even when the assertion fails.
        return new HttpError(400, 'passkey_invalid');
      }

      await tx
        .update(credentials)
        .set({ counter: verified.newCounter, backupState: verified.credentialBackedUp })
        .where(eq(credentials.id, key.id));

      const returnTo = this.returnTo(state);

      if (state.origin !== this.config.origin) {
        return this.issueCompletion(tx, flow, state, returnTo);
      }

      const proven = await this.prove(tx, flow, state);

      return { ...proven, returnTo };
    });

    if (HttpError.is(result)) {
      throw result;
    }

    return result;
  }

  private async live(tx: Transaction, sid: string, id: string, version: number) {
    // The account lock precedes both session locks and the operation/credential writes.
    const [user] = await tx.select().from(users).where(eq(users.id, id)).for('update');
    const { sess } = await lockSession(tx, sid);
    const session = sess as { passport?: { user?: unknown }; totpEnrolled?: string };
    const stored = session.passport?.user;

    if (!user?.email || !user.emailVerifiedAt || user.authVersion !== version) {
      throw required();
    }

    const allowed = await this.browserMethod(tx, user, stored);

    if (!allowed) {
      throw required();
    }

    return { user, sid, verifiedAt: user.emailVerifiedAt, sessionFactor: session.totpEnrolled };
  }

  private async browserMethod(tx: Transaction, user: User, stored: unknown) {
    return (
      validPrincipal(stored) &&
      stored.id === user.id &&
      stored.version === user.authVersion &&
      stored.level === 'full' &&
      !stored.grantId &&
      stored.method !== 'local-agent' &&
      (stored.method !== 'password' || Boolean(user.passwordHash)) &&
      activeMethod(tx, stored)
    );
  }

  private async sourceOperation(tx: Transaction, browser: Browser, { operationId, verifier }: Ref) {
    const { id, version } = requireFullBrowser(browser.current);
    const { sid, origin } = browser;
    const identity = await this.live(tx, sid, id, version);
    const { flow, state } = await this.operation(tx, sid, operationId, id, version);

    if (state.origin !== origin || !matches(digest(this.config.secret, purpose, verifier), state.verifierHash)) {
      throw required();
    }

    return { flow, state, identity };
  }

  private async operation(tx: Transaction, sid: string, operationId: string, id: string, version: number) {
    const flow = await this.flows.locked(tx, sid, operationId, purpose, required);
    const state = flow.data.changeProof;

    if (flow.userId !== id || flow.authVersion !== version || !state) {
      throw required();
    }

    return { flow, state };
  }

  private async vaultReference(sid: string, input: ChangeProofBody<'options'>) {
    const [operationId] = 'launchRef' in input ? input.launchRef.split('.') : [input.operationId];
    const [flow] = await this.database
      .select()
      .from(flows)
      .where(and(eq(flows.id, operationId), eq(flows.purpose, purpose)));

    if (!flow?.userId || flow.authVersion === null || !flow.data.changeProof) {
      throw required();
    }

    this.vaultBinding(sid, flow, flow.data.changeProof, input);

    return { operationId, sid: flow.sessionId, userId: flow.userId, version: flow.authVersion };
  }

  private vaultBinding(sid: string, flow: Flow, state: State, input: ChangeProofBody<'options'>) {
    if (
      state.method !== 'passkey' ||
      state.proven ||
      state.completion ||
      flow.attempts >= 5 ||
      (state.origin === this.config.origin && flow.sessionId !== sid)
    ) {
      throw required();
    }

    if ('launchRef' in input) {
      const [, secret] = input.launchRef.split('.');
      const launch = state.launch;

      if (
        !launch ||
        launch.expiresAt <= Date.now() ||
        !matches(digest(this.config.secret, 'change-proof-launch', secret), launch.digest)
      ) {
        throw required();
      }
    } else if (state.vaultSid !== sid) {
      throw required();
    }
  }

  private async vaultOperation(
    tx: Transaction,
    sid: string,
    reference: Awaited<ReturnType<ChangeProof['vaultReference']>>,
    input: ChangeProofBody<'options'>,
  ) {
    const { user } = await this.live(tx, reference.sid, reference.userId, reference.version);

    if (sid !== reference.sid) {
      const { sess } = await lockSession(tx, sid);
      const stored = (sess as { passport?: { user?: unknown } }).passport?.user;

      const accepted = await this.browserMethod(tx, user, stored);

      if (stored !== undefined && !accepted) {
        throw new AuthHttpError(403, 'permission_denied');
      }
    }

    const { flow, state } = await this.operation(tx, reference.sid, reference.operationId, user.id, user.authVersion);

    this.vaultBinding(sid, flow, state, input);

    const key = await combinedPasskey(tx, user.id, this.config.vaultRpId);

    if (key?.id !== state.source) {
      throw required();
    }

    return { flow, state, key };
  }

  private async recheck(tx: Transaction, flow: Flow, state: State, identity: Awaited<ReturnType<ChangeProof['live']>>) {
    const { source } = await proofSource(tx, this.config, identity, state.method, state.action);

    if (state.source !== source || (state.method === 'email' && flow.email !== identity.user.email)) {
      throw required();
    }
  }

  private async issueCompletion(tx: Transaction, flow: Flow, state: State, returnTo: string) {
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = Math.min(flow.expiresAt.getTime(), Date.now() + 60_000);
    const completion = { digest: this.completionDigest(flow.id, secret), expiresAt };

    await tx
      .update(flows)
      .set({ data: { changeProof: { ...state, completion } } })
      .where(eq(flows.id, flow.id));

    return { expiresAt: new Date(expiresAt).toISOString(), returnTo: `${returnTo}#${secret}` };
  }

  private async complete(tx: Transaction, flow: Flow, state: State, secret: string) {
    const pending = state.completion;

    if (!pending) {
      throw required();
    }

    await this.flows.reserve(flow.sessionId, flow.id, purpose, tx);

    if (pending.expiresAt <= Date.now()) {
      throw required();
    }

    if (!matches(this.completionDigest(flow.id, secret), pending.digest)) {
      return unavailable();
    }

    return this.prove(tx, flow, state);
  }

  private completionDigest(id: string, secret: string) {
    return digest(this.config.secret, `change-proof-completion:${id}`, secret);
  }

  private async prove(tx: Transaction, flow: Flow, state: State) {
    const now = Date.now();
    const expiresAt = new Date(Math.min(flow.expiresAt.getTime(), now + freshMaxAge));

    if (expiresAt.getTime() <= now) {
      throw required();
    }

    const proven: State = { ...state, proven: true, completion: undefined };

    await tx
      .update(flows)
      .set({ data: { changeProof: proven }, expiresAt, codeHash: null })
      .where(eq(flows.id, flow.id));

    return { expiresAt: expiresAt.toISOString() };
  }

  private sourceOrigin(action: ChangeIntent['action']) {
    if (action === 'link-google') {
      return this.config.authOrigin ?? this.config.mainOrigin ?? this.config.origin;
    }

    if (action === 'remove-passkey') {
      return this.config.origin;
    }

    return this.config.appOrigin ?? this.config.origin;
  }

  private returnTo(state: State) {
    const settings = changeSettings(state.action, state.locale);

    if (!settings) {
      throw required();
    }

    return state.origin + settings;
  }
}
