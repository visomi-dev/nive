import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import type * as GoogleAuth from 'google-auth-library';

const clientId = 'nive-e2e-synthetic.apps.googleusercontent.com';
const secret = 'nive-e2e-synthetic-google-secret';

if (
  process.env['NODE_ENV'] !== 'test' ||
  process.env['GOOGLE_AUTH_CLIENT_ID'] !== clientId ||
  process.env['GOOGLE_AUTH_CLIENT_SECRET'] !== secret
) {
  throw new Error('isolated_google_fixture_required');
}

const requireApi = createRequire(resolve('apps/web/api/package.json'));
const { OAuth2Client } = requireApi('google-auth-library') as typeof GoogleAuth;

OAuth2Client.prototype.getToken = async function (this: GoogleAuth.OAuth2Client, options: GoogleAuth.GetTokenOptions) {
  const [prefix, challenge, nonce, id] = options.code.split('.');
  const verifier = options.codeVerifier ?? '';
  const computed = createHash('sha256').update(verifier).digest('base64url');
  const redirect = new URL('/api/auth/google/callback', process.env['SITE_ORIGIN']).href;
  const configuredSecret = Object.getOwnPropertyDescriptor(this, '_clientSecret')?.value;

  if (
    configuredSecret !== secret ||
    options.redirect_uri !== redirect ||
    !/^[\w-]{43}$/.test(verifier) ||
    challenge !== computed ||
    !['synthetic', 'synthetic-email'].includes(prefix) ||
    !/^[\w-]{43}$/.test(nonce) ||
    !/^[\w-]{36}$/.test(id)
  ) {
    throw new Error('synthetic_google_exchange_invalid');
  }

  return { tokens: { id_token: [prefix, nonce, id].join('.') } };
} as typeof OAuth2Client.prototype.getToken;

OAuth2Client.prototype.verifyIdToken = (async ({ idToken, audience }) => {
  const [prefix, nonce, id] = idToken.split('.');

  if (
    audience !== clientId ||
    !['synthetic', 'synthetic-email'].includes(prefix) ||
    !/^[\w-]{43}$/.test(nonce) ||
    !/^[\w-]{36}$/.test(id)
  ) {
    throw new Error('synthetic_google_token_invalid');
  }

  const domain = prefix === 'synthetic-email' ? 'example.test' : 'gmail.com';

  return {
    getPayload: () => ({
      iss: 'https://accounts.google.com',
      nonce,
      sub: id,
      email: `${id}@${domain}`,
      email_verified: true,
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
  };
}) as typeof OAuth2Client.prototype.verifyIdToken;
