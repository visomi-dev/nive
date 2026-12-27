import { DATABASE, DATABASE_POOL, type Database } from '@visomi-stack/backend-db';
import {
  AuthMail,
  createInjector,
  MAIL_TRANSPORT,
  MAIL_ORIGIN,
  REALTIME_PUBLISHER,
  type MailTransport,
  type RealtimePublisher,
} from '@visomi-stack/backend-shared';
import { HttpError } from '@visomi-stack/web-backend-shared';
import type { Request, RequestHandler } from 'express';
import session from 'express-session';
import { Passport } from 'passport';
import type { Pool } from 'pg';

import { createVaultWatch } from '../db/vault-watch';

import { ChangeProof } from './change-proof/service';
import { DevicesController } from './devices/controller';
import { Devices } from './devices/service';
import { EmailController } from './email/controller';
import { EmailIdentity } from './email/service';
import { GoogleController } from './google/controller';
import { SessionHandoff } from './sessions/handoff';
import { Google } from './google/service';
import { MethodsController } from './methods/controller';
import { Methods } from './methods/service';
import { PasskeysController } from './passkeys/controller';
import { PasskeyChallenges } from './passkeys/challenges';
import { PasskeyRecoveryController } from './passkeys/recovery-controller';
import { PasskeyRecovery } from './passkeys/recovery';
import { PasskeyReplacement } from './passkeys/replacement';
import { FirstPasskeyProof } from './passkeys/first-proof';
import { Passkeys } from './passkeys/service';
import { PasswordController } from './password/controller';
import { Passwords } from './password/service';
import { RecoveryController } from './recovery/controller';
import { Recovery } from './recovery/service';
import { SessionsController } from './sessions/controller';
import { SessionResponses } from './sessions/response';
import { Sessions } from './sessions/service';
import { SessionStore } from './sessions/store';
import {
  AUTHORIZATION_POLICY,
  Authorization,
  anonymous,
  denyPermissions,
  type AuthorizationPolicy,
} from './shared/authorization';
import { AUTH_CONFIG, cookieScope, surfaceOrigin, type AuthConfig } from './shared/config';
import { Flows } from './shared/flows';
import { sessionView } from './shared/http';
import { readPrincipal } from './shared/identity';
import { SecurityNotifications } from './shared/notifications';
import { RequestLimitStore } from './shared/request-limit-store';
import { TotpController } from './totp/controller';
import { Factors } from './totp/service';

const initialized = Symbol.for('visomi-stack.authentication.v1');

type InitializedRequest = Request & { [initialized]?: object };
export type AuthRuntime = ReturnType<typeof createAuthentication>;

export function createAuthentication(options: {
  database: Database;
  pool: Pool;
  config: AuthConfig;
  mail?: MailTransport;
  authorize?: AuthorizationPolicy;
  realtimePublisher?: RealtimePublisher;
}) {
  const { database, pool, config } = options;
  const passport = new Passport();
  const injector = createInjector([
    { provide: DATABASE, useValue: database },
    { provide: DATABASE_POOL, useValue: pool },
    { provide: AUTH_CONFIG, useValue: config },
    { provide: MAIL_TRANSPORT, useValue: options.mail },
    { provide: MAIL_ORIGIN, useValue: config.siteOrigin ?? config.authOrigin ?? config.mainOrigin ?? config.origin },
    { provide: REALTIME_PUBLISHER, useValue: options.realtimePublisher },
    { provide: AUTHORIZATION_POLICY, useValue: options.authorize ?? denyPermissions },
    Authorization,
    AuthMail,
    SessionStore,
    Flows,
    ChangeProof,
    Factors,
    Passwords,
    EmailIdentity,
    Sessions,
    Methods,
    SecurityNotifications,
    Passkeys,
    FirstPasskeyProof,
    PasskeyReplacement,
    PasskeyRecovery,
    PasskeyRecoveryController,
    PasskeyChallenges,
    Google,
    SessionHandoff,
    Recovery,
    Devices,
    RequestLimitStore,
    SessionResponses,
    DevicesController,
    PasswordController,
    EmailController,
    GoogleController,
    TotpController,
    RecoveryController,
    SessionsController,
    MethodsController,
    PasskeysController,
  ]);
  const store = injector.get<SessionStore>(SessionStore);
  const devices = injector.get<Devices>(Devices);
  const authorization = injector.get<Authorization>(Authorization);
  const owner = {};

  passport.serializeUser<Express.User>((user, done) =>
    done(null, {
      id: user.id,
      method: user.method,
      methodId: user.methodId,
      credentialId: user.credentialId,
      authenticatedAt: user.authenticatedAt,
      version: user.version,
      level: user.level,
      secondFactor: user.secondFactor,
      grantId: user.grantId,
    }),
  );
  const sessionOptions: session.SessionOptions = {
    store,
    secret: config.secret,
    name: config.cookieName,
    resave: false,
    saveUninitialized: false,
    // SSR needs the session on cross-site top-level navigations. CSRF tokens guard mutations.
    cookie: { httpOnly: true, secure: config.secure, sameSite: 'lax', path: '/', maxAge: config.sessionMaxAge },
  };
  const readSession = session(sessionOptions);
  const surfaces = new Map<string, RequestHandler>([[config.origin, readSession]]);

  for (const origin of [config.authOrigin ?? config.mainOrigin, config.appOrigin]) {
    if (origin) {
      surfaces.set(origin, session({ ...sessionOptions, ...cookieScope(config, origin) }));
    }
  }

  const readHttpSession: RequestHandler =
    surfaces.size === 1
      ? readSession
      : (request, response, next) => {
          const origin = surfaceOrigin(config, request.get('host'));

          return surfaces.get(origin)!(request, response, next);
        };
  const middleware: RequestHandler[] = [
    readHttpSession,
    passport.initialize(),
    async (request: InitializedRequest, _response, next) => {
      try {
        // Keep restoration read-only. Passport deletes a rejected principal from the session,
        // which can make a delayed response reissue the cookie for a session that just rotated.
        const user = await readPrincipal(database, request.session.passport?.user);

        request.user = user || undefined;
      } catch {
        next(new Error('authentication_unavailable'));

        return;
      }

      request[initialized] = owner;
      next();
    },
  ];
  const requireInitialized: RequestHandler = (request: InitializedRequest, _response, next) => {
    next(
      request[initialized] === owner && request.session && typeof request.logIn === 'function'
        ? undefined
        : new HttpError(503, 'auth_initialization_missing'),
    );
  };

  return {
    changeProof: injector.get<ChangeProof>(ChangeProof),
    handoff: injector.get<SessionHandoff>(SessionHandoff),
    controllers: {
      devices: injector.get<DevicesController>(DevicesController),
      password: injector.get<PasswordController>(PasswordController),
      email: injector.get<EmailController>(EmailController),
      google: injector.get<GoogleController>(GoogleController),
      totp: injector.get<TotpController>(TotpController),
      recovery: injector.get<RecoveryController>(RecoveryController),
      sessions: injector.get<SessionsController>(SessionsController),
      methods: injector.get<MethodsController>(MethodsController),
      passkeys: injector.get<PasskeysController>(PasskeysController),
    },
    database,
    mail: options.mail,
    realtimePublisher: options.realtimePublisher,
    config,
    middleware,
    realtime: {
      origin: config.origin,
      requireOriginHost: Boolean(config.authOrigin ?? config.mainOrigin),
      readSession,
      watchVault: createVaultWatch(database),
      async readUser(serialized: unknown) {
        const principal = await readPrincipal(database, serialized);

        return principal && principal.level === 'full' ? principal.id : null;
      },
      async watchExpiration(sessionId: string, requestId: string) {
        const approval = await devices.status(sessionId, requestId);

        return approval.expiresAt.getTime();
      },
    },
    googleEnabled: Boolean(config.googleClientId),
    requireInitialized,
    snapshot(request: Request) {
      const { authenticated, user, access, method, nextStep } = sessionView(request);

      return { authenticated, user, access, method, nextStep };
    },
    requestLimits: injector.get<RequestLimitStore>(RequestLimitStore),
    anonymous,
    authenticated: authorization.authenticated.bind(authorization),
    authorized: authorization.authorized.bind(authorization),
    requireVerifiedSession: authorization.authenticated(),
    passkeys: injector.get<Passkeys>(Passkeys),
    password: injector.get<Passwords>(Passwords),
    email: injector.get<EmailIdentity>(EmailIdentity),
    sessions: injector.get<Sessions>(Sessions),
    methods: injector.get<Methods>(Methods),
    notifications: injector.get<SecurityNotifications>(SecurityNotifications),
    flows: injector.get<Flows>(Flows),
    factors: injector.get<Factors>(Factors),
    google: injector.get<Google>(Google),
    recovery: injector.get<Recovery>(Recovery),
    devices,
  };
}
