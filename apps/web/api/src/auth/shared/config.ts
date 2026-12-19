import { InjectionToken } from '@visomi-stack/backend-shared';

export type AuthConfig = ReturnType<typeof authConfig>;

export const freshMaxAge = 5 * 60_000;

export const AUTH_CONFIG = new InjectionToken<AuthConfig>('authentication config');

export function authConfig(input: {
  origin: string;
  rpId: string;
  authOrigin?: string;
  siteOrigin?: string;
  mainOrigin?: string;
  secret: string;
  googleClientId?: string;
  totpKey?: string;
}) {
  let origin: URL;

  try {
    origin = new URL(input.origin);
  } catch {
    throw new Error('auth_configuration_invalid');
  }

  if (
    input.totpKey !== undefined &&
    (!/^[A-Za-z0-9_-]{43}$/.test(input.totpKey) || Buffer.from(input.totpKey, 'base64url').length !== 32)
  ) {
    throw new Error('auth_configuration_invalid');
  }

  const auth = input.authOrigin && new URL(input.authOrigin);
  const validAuth = !auth || (auth.origin !== origin.origin && validOrigin(auth, input.authOrigin!, input.rpId));

  if (
    !validOrigin(origin, input.origin, input.rpId) ||
    !validAuth ||
    typeof input.secret !== 'string' ||
    Buffer.byteLength(input.secret) < 32
  ) {
    throw new Error('auth_configuration_invalid');
  }

  return Object.freeze({
    ...input,
    authCookieName: origin.protocol === 'https:' ? '__Host-visomi.auth' : 'visomi.auth',
    secure: origin.protocol === 'https:',
    cookieName: origin.protocol === 'https:' ? '__Host-visomi.sid' : 'visomi.sid',
    flowMaxAge: 10 * 60_000,
    sessionMaxAge: 30 * 24 * 60 * 60_000,
    challengeMaxAge: 3 * 60_000,
    freshMaxAge,
  });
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
