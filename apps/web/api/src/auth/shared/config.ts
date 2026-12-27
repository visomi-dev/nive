import { createHmac } from 'node:crypto';

import { InjectionToken } from '@visomi-stack/backend-shared';
import { validProductionVaultOrigins } from '@visomi-stack/web-backend-shared';

export type AuthConfig = ReturnType<typeof authConfig>;

export const freshMaxAge = 5 * 60_000;

export const AUTH_CONFIG = new InjectionToken<AuthConfig>('authentication config');

export function authConfig(input: {
  origin: string | undefined;
  authOrigin?: string;
  appOrigin?: string;
  siteOrigin?: string;
  mainOrigin?: string;
  secret: string;
  googleClientId?: string;
  totpKey?: string;
}) {
  const origin = parseOrigin(input.origin);
  const surfaces = [input.origin, input.authOrigin, input.appOrigin].filter((value): value is string => Boolean(value));

  validateOrigins(surfaces);

  if (process.env.NODE_ENV === 'production') {
    const auth = input.authOrigin === undefined ? undefined : parseOrigin(input.authOrigin);
    const app = input.appOrigin === undefined ? undefined : parseOrigin(input.appOrigin);

    if (!validProductionVaultOrigins(origin, auth, app)) {
      throw new Error('auth_configuration_invalid');
    }
  }

  validateTotpKey(input.totpKey);

  if (typeof input.secret !== 'string' || Buffer.byteLength(input.secret) < 32) {
    throw new Error('auth_configuration_invalid');
  }

  return Object.freeze({
    ...input,
    origin: origin.origin,
    vaultRpId: origin.hostname,
    appCookieName: origin.protocol === 'https:' ? '__Host-visomi.app' : 'visomi.app',
    authCookieName: origin.protocol === 'https:' ? '__Host-visomi.auth' : 'visomi.auth',
    secure: origin.protocol === 'https:',
    cookieName: origin.protocol === 'https:' ? '__Host-visomi.sid' : 'visomi.sid',
    flowMaxAge: 10 * 60_000,
    sessionMaxAge: 30 * 24 * 60 * 60_000,
    challengeMaxAge: 3 * 60_000,
    freshMaxAge,
  });
}

function parseOrigin(value: string | undefined): URL {
  try {
    return new URL(value ?? '');
  } catch {
    throw new Error('auth_configuration_invalid');
  }
}

function validateOrigins(surfaces: string[]): void {
  const invalid = surfaces.some((value) => !validOrigin(parseOrigin(value), value));

  if (new Set(surfaces).size !== surfaces.length || invalid) {
    throw new Error('auth_configuration_invalid');
  }
}

function validateTotpKey(key?: string): void {
  if (key !== undefined && (!/^[A-Za-z0-9_-]{43}$/.test(key) || Buffer.from(key, 'base64url').length !== 32)) {
    throw new Error('auth_configuration_invalid');
  }
}

function validOrigin(origin: URL, configured: string): boolean {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) || origin.hostname.endsWith('.localhost');

  const protocolAllowed = origin.protocol === 'https:' || (local && origin.protocol === 'http:');

  return (
    origin.origin === configured &&
    !origin.username &&
    !origin.password &&
    protocolAllowed &&
    (local || origin.hostname.includes('.'))
  );
}

export function cookieScope(config: AuthConfig, origin: string) {
  if (origin === (config.authOrigin ?? config.mainOrigin)) {
    return { name: config.authCookieName, secret: sessionSecret(config, origin) };
  }

  if (origin === config.appOrigin) {
    return { name: config.appCookieName, secret: sessionSecret(config, origin) };
  }

  return { name: config.cookieName, secret: config.secret };
}

function sessionSecret(config: AuthConfig, origin: string): string {
  return createHmac('sha256', config.secret).update(origin).digest('base64url');
}

export function surfaceOrigin(config: AuthConfig, host?: string): string {
  const origins = [config.authOrigin ?? config.mainOrigin, config.appOrigin];

  return origins.find((origin) => origin && new URL(origin).host === host) ?? config.origin;
}
