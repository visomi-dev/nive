import { createHmac } from 'node:crypto';

import { InjectionToken } from '@visomi-stack/backend-shared';
import { validProductionVaultOrigins } from '@visomi-stack/web-backend-shared';

export type AuthConfig = ReturnType<typeof authConfig>;

export const freshMaxAge = 5 * 60_000;

export const AUTH_CONFIG = new InjectionToken<AuthConfig>('authentication config');

export function authConfig(input: {
  origin: string | undefined;
  runtimeOrigin?: string;
  secret: string;
  googleClientId?: string;
  googleClientSecret?: string;
  totpKey?: string;
}) {
  const origin = parseOrigin(input.origin);
  const surfaces = [input.origin, input.runtimeOrigin].filter((value): value is string => Boolean(value));

  validateOrigins(surfaces);

  if (process.env['NODE_ENV'] === 'production') {
    validateProductionOrigins(origin, input.runtimeOrigin);
  }

  validateTotpKey(input.totpKey);

  if (typeof input.secret !== 'string' || Buffer.byteLength(input.secret) < 32) {
    throw new Error('auth_configuration_invalid');
  }

  const clientId = input.googleClientId?.trim();
  const clientSecret = input.googleClientSecret?.trim();
  const googleEnabled = Boolean(clientId && clientSecret);

  return Object.freeze({
    ...input,
    googleClientId: googleEnabled ? clientId : undefined,
    googleClientSecret: googleEnabled ? clientSecret : undefined,
    origin: origin.origin,
    vaultRpId: origin.hostname,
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

function validateProductionOrigins(origin: URL, runtimeOrigin?: string): void {
  const runtime = runtimeOrigin && parseOrigin(runtimeOrigin);
  const siteAllowed = origin.protocol === 'https:' || origin.hostname.endsWith('.localhost');
  const runtimeAllowed = !runtime || (validProductionVaultOrigins(runtime) && runtime.protocol === origin.protocol);

  if (!siteAllowed || !runtimeAllowed) {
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

export function requestOrigin(config: AuthConfig, host?: string): string {
  const legacy = config.runtimeOrigin;

  return legacy && new URL(legacy).host === host ? legacy : config.origin;
}

export function applicationSessionSecret(config: AuthConfig): string {
  return config.runtimeOrigin
    ? createHmac('sha256', config.secret).update(config.origin).digest('base64url')
    : config.secret;
}
