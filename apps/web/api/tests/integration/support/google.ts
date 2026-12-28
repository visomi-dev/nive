import { generateKeyPairSync, createSign, randomUUID } from 'node:crypto';

import { authenticator } from '@visomi-stack/dev-testing';
import { OAuth2Client, type GetTokenOptions } from 'google-auth-library';
import { afterEach, beforeEach, expect, vi } from 'vitest';

import { authenticationFixture } from './auth';

export const googleOAuthExchange = OAuth2Client.prototype as {
  getToken: (options: GetTokenOptions) => Promise<{ tokens: { id_token: string } }>;
};

export function googleAuthenticationFixture() {
  const f = authenticationFixture();
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const cert = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const tokens = new Map<string, string>();

  beforeEach(() => {
    tokens.clear();
    vi.spyOn(googleOAuthExchange, 'getToken').mockImplementation(async (options) => {
      const { code } = options;
      const idToken = code && tokens.get(code);

      if (!idToken) {
        throw new Error('Synthetic authorization code invalid');
      }

      tokens.delete(code);

      return { tokens: { id_token: idToken } };
    });
    vi.spyOn(OAuth2Client.prototype, 'getFederatedSignonCertsAsync').mockResolvedValue({
      certs: { synthetic: cert },
      format: 'PEM',
    } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  function signed(nonce: string, email: string, sub: string, changes = {}) {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'synthetic' })).toString('base64url');
    const claims = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: f.runtime.config.googleClientId,
        sub,
        email,
        email_verified: true,
        nonce,
        iat: now - 10,
        exp: now + 600,
        ...changes,
      }),
    ).toString('base64url');
    const signer = createSign('RSA-SHA256');

    signer.update(`${header}.${claims}`);

    return `${header}.${claims}.${signer.sign(pair.privateKey).toString('base64url')}`;
  }

  type Browser = Awaited<ReturnType<typeof f.client>>;

  function authorization(authorizationUrl: string, email: string, subject: string, changes = {}) {
    const parameters = new URL(authorizationUrl).searchParams;
    const state = parameters.get('state')!;
    const nonce = parameters.get('nonce')!;
    const code = randomUUID();

    tokens.set(code, signed(nonce, email, subject, changes));

    return { path: `/google/callback?${new URLSearchParams({ code, state })}`, nonce, flowId: state.split('.')[0] };
  }

  async function complete(browser: Browser, path: string) {
    const result = await browser.call('GET', path);
    const location = result.response.headers.get('location');

    if (location === null || location.includes('google=failed')) {
      return { ...result, location, outcome: 'failed', data: null };
    }

    const {
      data: { pending },
    } = await browser.call('POST', '/google/pending', {});

    if (pending) {
      return { ...result, location, outcome: 'pending', data: pending };
    }

    const { data } = await browser.call('GET', '/session');

    return { ...result, location, outcome: 'signed-in', data };
  }

  function start(browser: Browser, body: Record<string, unknown> = {}) {
    return browser.call('POST', '/google/start', body, { 'x-auth-locale': 'en' });
  }

  async function login(email: string, sub: string, changes = {}) {
    const browser = await f.client();
    const issued = await start(browser);
    const attempt = authorization(issued.data.authorizationUrl, email, sub, changes);
    const result = await complete(browser, attempt.path);

    return { browser, result, attempt };
  }

  async function passkeyAccount(email: string) {
    const browser = await f.client();
    const device = authenticator();
    const options = await browser.call('POST', '/passkeys/combined/registration/options', { email });

    expect(options.status).toBe(200);
    const registered = await browser.call('POST', '/passkeys/combined/registration/verify', {
      challengeId: options.data.challengeId,
      response: device.register(options.data.options.challenge, f.origin, f.runtime.config.vaultRpId),
    });

    expect(registered.status).toBe(201);
    expect(registered.data.access).toBe('unverified');
    const verified = await browser.call('POST', '/email/verify', {
      flowId: registered.data.flowId,
      code: f.lastCode(email),
    });

    expect(verified.status).toBe(200);
    expect(verified.data.access).toBe('full');
    const before = await browser.call('GET', '/vault/unlock-passkeys');

    expect(before.data.credentials).toHaveLength(1);

    return { browser, device, userId: verified.data.user.id as string, credentials: before.data.credentials };
  }

  return { fixture: f, signed, login, passkeyAccount, complete, authorization, start };
}
