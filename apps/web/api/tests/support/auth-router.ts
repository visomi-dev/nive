import { IncomingMessage, ServerResponse, type IncomingHttpHeaders } from 'node:http';
import { Socket } from 'node:net';

import { httpErrorHandler } from '@visomi-stack/web-backend-shared';
import type { Request, Response } from 'express';
import express, { json } from 'express';
import { MemoryStore } from 'express-rate-limit';
import { vi } from 'vitest';

import { createApp, type AppOptions } from '../../src/app';
import { DevicesController } from '../../src/auth/devices/controller';
import { Devices } from '../../src/auth/devices/service';
import { EmailController } from '../../src/auth/email/controller';
import { EmailIdentity } from '../../src/auth/email/service';
import { GoogleController } from '../../src/auth/google/controller';
import { MethodsController } from '../../src/auth/methods/controller';
import { PasskeysController } from '../../src/auth/passkeys/controller';
import { FirstPasskeyProof } from '../../src/auth/passkeys/first-proof';
import { PasskeyReplacement } from '../../src/auth/passkeys/replacement';
import { createVaultPasskeyRouter } from '../../src/auth/passkeys/router';
import { Passkeys } from '../../src/auth/passkeys/service';
import { PasswordController } from '../../src/auth/password/controller';
import { RecoveryController } from '../../src/auth/recovery/controller';
import { authErrorHandler, createAuthRouter } from '../../src/auth/router';
import type { AuthRuntime } from '../../src/auth/runtime';
import { SessionHandoff } from '../../src/auth/sessions/handoff';
import { SessionsController } from '../../src/auth/sessions/controller';
import { Sessions } from '../../src/auth/sessions/service';
import { Authorization } from '../../src/auth/shared/authorization';
import { authConfig } from '../../src/auth/shared/config';
import { SecurityNotifications } from '../../src/auth/shared/notifications';
import { TotpController } from '../../src/auth/totp/controller';

import { storage } from './auth-state';
import { authInjector } from './injection';

export const challengeId = '11111111-1111-4111-8111-111111111111';
export const credentialId = '22222222-2222-4222-8222-222222222222';
export const user = {
  id: '33333333-3333-4333-8333-333333333333',
  credentialId,
  method: 'passkey' as const,
  methodId: credentialId,
  version: 1,
  level: 'full' as const,
  email: 'synthetic@example.test',
  emailVerified: true,
  authenticatedAt: 123456,
};
const credentialFields = { id: 'AQ', rawId: 'AQ', type: 'public-key' };

export const registration = {
  ...credentialFields,
  response: { clientDataJSON: 'Ag', attestationObject: 'Aw' },
};
export const response = {
  ...credentialFields,
  response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA' },
};
export const listedCredential = {
  id: credentialId,
  credentialId: response.id,
  label: 'Synthetic',
  labelIsCustom: false,
  providerName: null,
  createdAt: new Date(0).toISOString(),
  lastUsedAt: null,
  backupEligible: false,
  backupState: false,
};

export function routerFixture(
  config = authConfig({
    origin: 'http://localhost',
    secret: 'synthetic-session-secret-with-32-bytes',
  }),
  surface?: AppOptions['surface'],
) {
  const authenticatorSelection = { residentKey: 'required', userVerification: 'required' };
  const rpId = new URL(config.origin).hostname;
  const assertion = { challenge: 'AQ', rpId, userVerification: 'required', extensions: { prf: {} } };
  const passkeys = {
    registrationOptions: vi.fn().mockResolvedValue({
      challengeId,
      options: {
        challenge: 'AQ',
        rp: { id: rpId, name: 'Nive', extra: true },
        user: { id: 'AQ', name: 'Synthetic', displayName: 'Synthetic' },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        attestation: 'none',
        authenticatorSelection,
        extensions: { prf: {} },
      },
    }),
    authenticationOptions: vi.fn().mockResolvedValue({ challengeId, options: assertion }),
    vaultAuthenticationOptions: vi.fn().mockResolvedValue({ challengeId, options: assertion }),
    verifyVaultAuthentication: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockResolvedValue(user),
    authenticate: vi.fn().mockResolvedValue(user),
    list: vi.fn().mockResolvedValue([listedCredential]),
    vaultCredentialIds: vi.fn().mockResolvedValue([response.id]),
    rename: vi.fn().mockResolvedValue(undefined),
    revoke: vi.fn().mockResolvedValue(undefined),
  };
  const firstProof = { start: vi.fn() };
  const expiresAt = new Date(0).toISOString();
  const replacement = {
    start: vi.fn().mockResolvedValue({
      operationId: challengeId,
      expiresAt,
      assertion: { challengeId, options: assertion, expiresAt },
    }),
    prove: vi.fn().mockResolvedValue({ vaults: [], expiresAt }),
    registrationOptions: passkeys.registrationOptions,
    register: vi.fn().mockResolvedValue({ challengeId, options: assertion, expiresAt }),
    commit: vi.fn().mockResolvedValue(user),
    cancel: vi.fn().mockResolvedValue(undefined),
  };
  const save = vi.fn((callback: (error?: Error) => void) => callback());
  const destroy = vi.fn((callback: (error?: Error) => void) => callback());
  const logIn = vi.fn((_user: Express.User, callback: (error?: Error) => void) => callback());
  const requireInitialized = vi.fn((_request: Request, _response: Response, next: (error?: Error) => void) => next());
  const database = storage().db;
  const requestLimits = new MemoryStore();
  const notifications = { notify: vi.fn().mockResolvedValue(true) };
  const devices = { request: vi.fn() };
  const sessions = { listSessions: vi.fn() };
  const email = {
    emailStart: vi.fn().mockResolvedValue({ flowId: challengeId }),
    resumeCombinedVerification: vi.fn().mockResolvedValue(undefined),
  };
  const handoff = {
    startStepUp: vi.fn((_request: Request, result: Response) => result.json({ intent: 'synthetic-intent' })),
    readStepUp: vi.fn(() => ({ subjectId: user.id })),
    requireStepUp: vi.fn(),
    issueRequest: vi.fn((_request: Request, result: Response) => result.status(204).end()),
    exchangeRequest: vi.fn((_request: Request, result: Response) => result.status(204).end()),
  };
  const injector = authInjector(database, config, [
    { provide: Passkeys, useValue: passkeys },
    { provide: FirstPasskeyProof, useValue: firstProof },
    { provide: PasskeyReplacement, useValue: replacement },
    { provide: SessionHandoff, useValue: handoff },
    { provide: EmailIdentity, useValue: email },
    { provide: SecurityNotifications, useValue: notifications },
    ...(surface
      ? [
          { provide: Devices, useValue: devices },
          { provide: Sessions, useValue: sessions },
        ]
      : []),
  ]);
  const authorization = injector.get<Authorization>(Authorization);
  const auth = {
    authenticated: authorization.authenticated.bind(authorization),
    requireVerifiedSession: authorization.authenticated(),
    controllers: {
      devices: injector.get<DevicesController>(DevicesController),
      email: injector.get<EmailController>(EmailController),
      google: injector.get<GoogleController>(GoogleController),
      methods: injector.get<MethodsController>(MethodsController),
      passkeys: injector.get<PasskeysController>(PasskeysController),
      password: injector.get<PasswordController>(PasswordController),
      recovery: injector.get<RecoveryController>(RecoveryController),
      sessions: injector.get<SessionsController>(SessionsController),
      totp: injector.get<TotpController>(TotpController),
    },
    config,
    passkeys,
    requireInitialized,
    database,
    email,
    handoff,
    notifications,
    requestLimits,
  } as unknown as AuthRuntime;
  const app = express();

  if (surface) {
    app.use(createApp({ auth, surface, authMode: 'inherited' }));
  } else {
    app.use('/auth', createAuthRouter(auth), authErrorHandler);
    app.use(
      '/vault/unlock-passkeys',
      json(),
      createVaultPasskeyRouter(auth.controllers.passkeys, auth.authenticated),
      authErrorHandler,
    );
    app.use(httpErrorHandler);
  }

  const dispatch = (
    method: string,
    path: string,
    body?: unknown,
    options: { user?: Express.User; raw?: string; origin?: string; headers?: IncomingHttpHeaders } = {},
  ) => {
    const request = new IncomingMessage(new Socket()) as Request;
    const output = new ServerResponse(request);
    const data = options.raw ?? (body === undefined ? undefined : JSON.stringify(body));

    request.method = method;
    request.url = surface || path.startsWith('/vault/') ? path : `/auth${path}`;
    const origin = options.origin ?? config.origin;

    request.headers = { origin, host: new URL(origin).host, 'x-csrf-token': 'synthetic_csrf', ...options.headers };

    if (data !== undefined) {
      request.headers['content-type'] = 'application/json';
      request.headers['content-length'] = String(Buffer.byteLength(data));
    }

    Object.assign(request, {
      sessionID: 'synthetic-session',
      session: { csrf: 'synthetic_csrf', save, destroy },
      user: options.user,
      isAuthenticated: () => Boolean(request.user),
      logIn: (principal: Express.User, callback: (error?: Error) => void) => {
        request.user = principal;
        logIn(principal, callback);
      },
    });

    return new Promise<{ status: number; body: unknown; headers: ReturnType<ServerResponse['getHeaders']> }>(
      (resolve, reject) => {
        vi.spyOn(output, 'end').mockImplementation((chunk?: unknown) => {
          resolve({
            status: output.statusCode,
            body: chunk ? JSON.parse(String(chunk)) : undefined,
            headers: output.getHeaders(),
          });

          return output;
        });
        app(request, output as Response, reject);

        if (data !== undefined) {
          request.push(data);
        }

        request.push(null);
      },
    );
  };

  return {
    dispatch,
    passkeys,
    firstProof,
    replacement,
    notifications,
    database,
    save,
    destroy,
    logIn,
    requireInitialized,
    requestLimits,
    email,
    handoff,
    devices,
    sessions,
  };
}
