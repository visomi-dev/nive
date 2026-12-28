import { generateKeyPairSync, createSign } from 'node:crypto';

import { authenticator } from '@visomi-stack/dev-testing';
import { OAuth2Client } from 'google-auth-library';
import { afterEach, beforeEach, expect, vi } from 'vitest';

import { authenticationFixture } from './auth';

export function googleAuthenticationFixture() {
  const f = authenticationFixture();
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const cert = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  beforeEach(() => {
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

  async function login(email: string, sub: string, changes = {}) {
    const browser = await f.client();
    const start = await browser.call('POST', '/google/start', {});
    const token = signed(start.data.nonce, email, sub, changes);
    const result = await browser.call('POST', '/google/complete', { flowId: start.data.flowId, idToken: token });

    return { browser, result, start, token };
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

  return { fixture: f, signed, login, passkeyAccount };
}
