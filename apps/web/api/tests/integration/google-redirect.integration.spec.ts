import { createHash, randomUUID } from 'node:crypto';

import { authSchema } from '@visomi-stack/backend-db';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { authenticationFixture } from './support/auth';
import { googleAuthenticationFixture, googleOAuthExchange } from './support/google';

describe('Google API authorization redirect', () => {
  const { fixture, signed } = googleAuthenticationFixture();
  const destination = '/app/es/passkey/sign-up?google=failed&returnTo=%2Faccount';

  afterEach(() => vi.restoreAllMocks());

  it('restores account confirmation from the session and preserves the checked return path', async () => {
    const { email } = await fixture.signup(`${randomUUID()}@gmail.com`);
    const browser = await fixture.client();

    await expect(browser.call('POST', '/google/pending', {})).resolves.toMatchObject({ data: { pending: null } });

    const missingState = await browser.call('GET', '/google/callback?code=synthetic-code');

    expect(missingState.response.headers.get('location')).toBe('/app/en/passkey/sign-in?google=failed');
    const attempt = await browser.call('POST', '/google/start', { returnTo: '/personal' }, { 'x-auth-locale': 'en' });
    const parameters = new URL(attempt.data.authorizationUrl).searchParams;
    const query = new URLSearchParams({ code: 'synthetic-code', state: parameters.get('state')! });

    vi.spyOn(googleOAuthExchange, 'getToken').mockResolvedValue({
      tokens: { id_token: signed(parameters.get('nonce')!, email, randomUUID()) },
    });
    const confirmation = await browser.call('GET', `/google/callback?${query}`);

    expect(confirmation.response.headers.get('location')).toBe('/app/en/auth/google/confirm?returnTo=%2Fpersonal');

    await expect(browser.call('POST', '/google/pending', {})).resolves.toMatchObject({
      data: { pending: { factor: 'account', entry: 'sign-in' } },
    });
  });

  it('binds the state to its session, exchanges just once and ignores callback navigation parameters', async () => {
    const browser = await fixture.client();
    const other = await fixture.client();
    const attempt = await browser.call(
      'POST',
      '/google/start',
      {
        entry: 'sign-up',
        returnTo: '/account',
      },
      { 'x-auth-locale': 'es' },
    );
    const parameters = new URL(attempt.data.authorizationUrl).searchParams;
    const state = parameters.get('state')!;
    const nonce = parameters.get('nonce')!;
    const redirectUri = `${fixture.origin}/api/auth/google/callback`;
    const challenge = parameters.get('code_challenge')!;
    const sub = randomUUID();
    const exchange = vi.spyOn(googleOAuthExchange, 'getToken').mockImplementation(async (options) => {
      expect(options).toMatchObject({ code: 'synthetic-code', redirect_uri: redirectUri });
      const verifier = (options as { codeVerifier: string }).codeVerifier;

      expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);

      return { tokens: { id_token: signed(nonce, `${sub}@gmail.com`, sub) } };
    });

    expect(attempt.status).toBe(201);
    expect(Object.keys(attempt.data)).toEqual(['authorizationUrl']);
    expect(Object.fromEntries(parameters)).toMatchObject({
      response_type: 'code',
      scope: 'openid email',
      nonce: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: 'S256',
      redirect_uri: redirectUri,
    });

    const query = new URLSearchParams({
      state,
      code: 'synthetic-code',
      returnTo: 'https://external.example.test',
      hl: 'en',
    });

    const path = `/google/callback?${query}`;
    const wrong = await other.call('GET', path);

    expect(wrong.response.headers.get('location')).toBe('/app/en/passkey/sign-in?google=failed');
    expect(exchange).not.toHaveBeenCalled();

    const results = await Promise.all([browser.call('GET', path), browser.call('GET', path)]);

    expect(results.map(({ response }) => response.headers.get('location')).sort()).toEqual([
      '/app/en/passkey/sign-in?google=failed',
      '/app/es/account',
    ]);
    expect(exchange).toHaveBeenCalledOnce();

    const success = results.find(({ response }) => response.headers.get('location') === '/app/es/account')!;

    expect(success.status).toBe(303);
    expect(success.response.headers.get('cache-control')).toBe('no-store');
    expect(success.response.headers.get('referrer-policy')).toBe('no-referrer');
    const body = await success.response.text();

    expect(body).toBe('');

    const retry = await browser.call('GET', path);

    expect(retry.response.headers.get('location')).toBe('/app/en/passkey/sign-in?google=failed');
    expect(exchange).toHaveBeenCalledOnce();
  });

  it.each(['POST', 'HEAD'])('declines %s callbacks', async (method) => {
    const browser = await fixture.client();
    const callback = await browser.call(method, '/google/callback');

    expect(callback.status).toBe(405);
    expect(callback.response.headers.get('allow')).toBe('GET');
    expect(callback.response.headers.get('cache-control')).toBe('no-store');
    expect(callback.response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it.each(['denial', 'exchange-failed', 'timeout', 'nonce', 'audience', 'state', 'malformed-state', 'expired'])(
    'fails closed for %s',
    async (failure) => {
      const browser = await fixture.client();
      const attempt = await browser.call(
        'POST',
        '/google/start',
        { entry: 'sign-up', returnTo: '/account' },
        {
          'x-auth-locale': 'es',
        },
      );
      const parameters = new URL(attempt.data.authorizationUrl).searchParams;
      const sub = randomUUID();
      const token = signed(
        failure === 'nonce' ? 'wrong' : parameters.get('nonce')!,
        `${sub}@gmail.com`,
        sub,
        failure === 'audience' ? { aud: 'wrong' } : {},
      );
      const exchange = vi.spyOn(googleOAuthExchange, 'getToken');

      if (failure === 'exchange-failed' || failure === 'timeout') {
        exchange.mockRejectedValue(
          new DOMException('Synthetic exchange failure', failure === 'timeout' ? 'TimeoutError' : 'NetworkError'),
        );
      } else {
        exchange.mockImplementation(async () => ({ tokens: { id_token: token } }));
      }

      let state = parameters.get('state')!;

      if (failure === 'state') {
        state = state.replace(/.$/, (character) => (character === 'a' ? 'b' : 'a'));
      } else if (failure === 'malformed-state') {
        state += '.';
      } else if (failure === 'expired') {
        await fixture.db
          .update(authSchema.flows)
          .set({ createdAt: new Date(Date.now() - 2_000), expiresAt: new Date(Date.now() - 1_000) })
          .where(eq(authSchema.flows.id, state.split('.')[0]));
      }

      const query = new URLSearchParams({
        state,
        ...(failure === 'denial' ? { error: 'access_denied' } : { code: 'synthetic-code' }),
      });
      const result = await browser.call('GET', `/google/callback?${query}`);

      expect(result.status).toBe(303);
      expect(result.response.headers.get('location')).toBe(
        ['state', 'malformed-state'].includes(failure) ? '/app/en/passkey/sign-in?google=failed' : destination,
      );
      expect(exchange).toHaveBeenCalledTimes(
        ['denial', 'state', 'malformed-state', 'expired'].includes(failure) ? 0 : 1,
      );

      await expect(browser.call('GET', '/session')).resolves.toMatchObject({ data: { authenticated: false } });
    },
  );
});

describe('Google is disabled with a blank secret', () => {
  const fixture = authenticationFixture({ googleSecret: '  ' });

  it('keeps the API available and refuses Google endpoints', async () => {
    const browser = await fixture.client();

    await expect(browser.call('GET', '/providers')).resolves.toMatchObject({ data: { google: { enabled: false } } });

    await expect(browser.call('POST', '/google/start', {})).resolves.toMatchObject({
      status: 404,
      data: { error: 'google_disabled' },
    });

    await expect(browser.call('GET', '/google/callback')).resolves.toMatchObject({
      status: 404,
      data: { error: 'google_disabled' },
    });
  });
});
