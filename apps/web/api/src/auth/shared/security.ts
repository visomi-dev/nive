import { createHmac, timingSafeEqual } from 'node:crypto';

import { AuthHttpError, HttpError } from '@visomi-stack/web-backend-shared';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { Router } from 'express';
import { rateLimit as expressRateLimit } from 'express-rate-limit';

import { freshMaxAge, requestOrigin, type AuthConfig } from './config';
import { requireFull } from './identity';
import type { RequestLimitStore } from './request-limit-store';

export function csrf(config: AuthConfig): RequestHandler {
  return (request, _response, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      next();

      return;
    }

    const supplied = request.get('x-csrf-token');
    const expected = request.session?.csrf;

    const host = request.get('host');
    const origin = requestOrigin(config, host);

    if (
      host !== new URL(origin).host ||
      request.get('origin') !== origin ||
      !supplied ||
      !expected ||
      Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
    ) {
      next(new AuthHttpError(403, 'csrf_invalid'));

      return;
    }

    next();
  };
}

type RequestLimitScope =
  'auth' | 'vault-address' | 'vault-account' | 'vault-activity' | 'documents-address' | 'documents-account';

function limitSubject(scope: RequestLimitScope, config: AuthConfig, request: Request) {
  const hmac = createHmac('sha256', config.secret);

  if (scope === 'vault-account' || scope === 'vault-activity' || scope === 'documents-account') {
    // Account budgets run after session, CSRF and browser guards.
    const prefix = `${scope}:`;

    return prefix + hmac.update(prefix).update(requireFull(request.user).id).digest('hex');
  }

  const prefix = { auth: '', 'vault-address': 'vault:', 'documents-address': 'documents:' }[scope];

  return hmac
    .update(prefix)
    .update(request.ip ?? 'unknown')
    .digest('hex');
}

export function rateLimit(store: RequestLimitStore, config: AuthConfig, scope: RequestLimitScope = 'auth'): Router {
  const router = Router();
  const options = {
    windowMs: 60_000,
    store,
    legacyHeaders: false,
    standardHeaders: false,
    passOnStoreError: false,
    skip: (request: Request) => request.method === 'OPTIONS',
    handler: rejectLimitedRequest,
    // Both limiters share a stateless adapter, with distinct subject/global keys.
    // Address keys deliberately retain the existing exact-address HMAC policy.
    validate: { unsharedStore: false, keyGeneratorIpFallback: false },
    // Third-party diagnostics can contain request/database values. HTTP errors
    // already reach the owner's controlled error boundary; never log these objects.
    logger: { error: discardLimitDiagnostic, warn: discardLimitDiagnostic },
  } as const;

  router.use(
    expressRateLimit({
      ...options,
      limit: 60,
      keyGenerator: (request: Request) => limitSubject(scope, config, request),
    }),
  );
  const globalKey = scope.startsWith('documents-') ? 'documents:global' : 'global';

  router.use(expressRateLimit({ ...options, limit: 1000, keyGenerator: () => globalKey }));

  return router;
}

function rejectLimitedRequest(_request: Request, response: Response, next: NextFunction): void {
  response.setHeader('Retry-After', '60');
  next(new HttpError(429, 'rate_limited'));
}

function discardLimitDiagnostic(): void {
  // Raw library diagnostics are outside the operational telemetry allowlist.
}

export function requireFresh(user: Express.User | undefined, config: Pick<AuthConfig, 'freshMaxAge'>): Express.User {
  if (!user) {
    throw new AuthHttpError(401, 'authentication_required');
  }

  if (
    !Number.isFinite(user.authenticatedAt) ||
    Date.now() - user.authenticatedAt > config.freshMaxAge ||
    user.authenticatedAt > Date.now()
  ) {
    throw new AuthHttpError(401, 'reauthentication_required');
  }

  return user;
}

export function requireRecoveryAuthentication(user: Express.User): void {
  requireFresh(user, { freshMaxAge });

  if (user.method !== 'passkey' && !((user.method === 'password' || user.method === 'google') && user.secondFactor)) {
    throw new AuthHttpError(401, 'reauthentication_required');
  }
}

export function requireVaultOrigin(request: Request, config: AuthConfig): void {
  if (request.get('origin') !== config.origin || request.get('host') !== new URL(config.origin).host) {
    throw new AuthHttpError(403, 'permission_denied');
  }
}
