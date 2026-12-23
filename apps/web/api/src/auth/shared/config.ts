import { createHmac } from 'node:crypto';

import { InjectionToken } from '@visomi-stack/backend-shared';

export type AuthConfig = ReturnType<typeof authConfig>;

export const freshMaxAge = 5 * 60_000;

export const AUTH_CONFIG = new InjectionToken<AuthConfig>('authentication config');

export function authConfig(input: {
  origin: string;
  rpId: string;
  authOrigin?: string;
  appOrigin?: string;
  siteOrigin?: string;
  mainOrigin?: string;
  secret: string;
  googleClientId?: string;
  totpKey?: string;
  singlePasskeySignup?: string;
}) {
  const singlePasskeySignup = singlePasskeySignupMode(input.singlePasskeySignup);

  const origin = parseOrigin(input.origin);
  const surfaces = [input.origin, input.authOrigin, input.appOrigin].filter((value): value is string => Boolean(value));

  validateOrigins(surfaces, input.rpId);
  validateTotpKey(input.totpKey);

  if (typeof input.secret !== 'string' || Buffer.byteLength(input.secret) < 32) {
    throw new Error('auth_configuration_invalid');
  }

  return Object.freeze({
    ...input,
    singlePasskeySignup,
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

export const invalidSinglePasskeySignup = 'SINGLE_PASSKEY_SIGNUP must be off, preview, or on';

export function singlePasskeySignupMode(value = process.env['SINGLE_PASSKEY_SIGNUP']) {
  const mode = value ?? 'off';

  if (mode !== 'off' && mode !== 'preview' && mode !== 'on') {
    throw new Error(invalidSinglePasskeySignup);
  }

  return mode;
}

function parseOrigin(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error('auth_configuration_invalid');
  }
}

function validateOrigins(surfaces: string[], rpId: string): void {
  const invalid = surfaces.some((value) => !validOrigin(parseOrigin(value), value, rpId));

  if (new Set(surfaces).size !== surfaces.length || invalid) {
    throw new Error('auth_configuration_invalid');
  }
}

function validateTotpKey(key?: string): void {
  if (key !== undefined && (!/^[A-Za-z0-9_-]{43}$/.test(key) || Buffer.from(key, 'base64url').length !== 32)) {
    throw new Error('auth_configuration_invalid');
  }
}

function validOrigin(origin: URL, configured: string, rpId: string): boolean {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) || origin.hostname.endsWith('.localhost');

  const protocolAllowed = origin.protocol === 'https:' || (local && origin.protocol === 'http:');

  return (
    origin.origin === configured &&
    !origin.username &&
    !origin.password &&
    protocolAllowed &&
    Boolean(rpId) &&
    (local || rpId.includes('.')) &&
    (origin.hostname === rpId || origin.hostname.endsWith(`.${rpId}`))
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
