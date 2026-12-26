import { HttpError } from '@visomi-stack/web-backend-shared';
import { describe, expect, it } from 'vitest';

import { challengeId, routerFixture, user } from '../../../tests/support/auth-router';
import { authConfig } from '../shared/config';

import { vaultPasskeyContracts } from './contract';

const routes = (singlePasskeySignup: 'off' | 'on') =>
  routerFixture(
    authConfig({
      origin: 'https://vault.example.test',
      authOrigin: 'https://auth.example.test',
      rpId: 'example.test',
      singlePasskeySignup,
      secret: 'synthetic-session-secret-with-32-bytes',
    }),
  );

describe('combined registration resumption and step-up routes', () => {
  const path = '/passkeys/combined';

  it('reports stale challenges consistently during resume', async () => {
    const fixture = routes('on');
    const verify = `${path}/registration/verify`;
    const response = {
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'Ag', attestationObject: 'Aw' },
    };
    const stale = new HttpError(400, 'challenge_invalid');

    fixture.passkeys.register.mockRejectedValueOnce(stale);

    await expect(fixture.dispatch('POST', verify, { challengeId, response })).resolves.toMatchObject({
      body: { error: 'challenge_invalid' },
    });

    for (const [failure, expected] of [
      [new Error('synthetic'), 'authentication_unavailable'],
      [new HttpError(400, 'passkey_invalid'), 'passkey_invalid'],
      [stale, 'challenge_invalid'],
    ] as const) {
      fixture.passkeys.register.mockRejectedValueOnce(failure);

      await expect(fixture.dispatch('POST', verify, { challengeId, response, resume: true })).resolves.toMatchObject({
        body: { error: expected },
      });
    }
  });

  it('wires combined step-up intent through assertion options and verification', async () => {
    const fixture = routes('off');
    const start = await fixture.dispatch('POST', '/handoff/step-up', { target: 'vault' }, { user });

    expect(start.body).toEqual({ intent: 'synthetic-intent' });

    const { intent } = start.body as { intent: string };
    const credentialId = 'AQ';
    const options = `${path}/step-up/options`;

    await expect(fixture.dispatch('POST', `${path}/authentication/options`, { credentialId })).resolves.toMatchObject({
      status: 400,
    });

    expect(fixture.passkeys.authenticationOptions).not.toHaveBeenCalled();

    await expect(fixture.dispatch('POST', `${path}/authentication/options`, { intent })).resolves.toMatchObject({
      status: 400,
    });

    await expect(fixture.dispatch('POST', options, { intent })).resolves.toMatchObject({ status: 200 });

    expect(fixture.passkeys.authenticationOptions).toHaveBeenLastCalledWith('synthetic-session', 'combined', {
      credentialId: undefined,
      subjectId: user.id,
      intent,
    });

    const response = {
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA' },
    };

    await expect(
      fixture.dispatch('POST', `${path}/step-up/verify`, { challengeId, response, intent }),
    ).resolves.toMatchObject({ status: 200 });

    expect(fixture.handoff.requireStepUp).toHaveBeenCalledWith(intent, user);
  });
});

const vaultOwner = { user, origin: 'https://vault.example.test' };
const accountOwner = { user, origin: 'https://auth.example.test' };
const credential = { id: 'AQ', rawId: 'AQ', type: 'public-key' };
const registration = { ...credential, response: { clientDataJSON: 'Ag', attestationObject: 'Aw' } };
const assertion = { ...credential, response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA' } };

it('starts independent proof and registers the first passkey for the Vault session', async () => {
  const fixture = routes('on');
  const path = '/passkeys/change';
  const owner = { ...vaultOwner, user: { ...user, method: 'password' as const }, headers: { 'x-auth-locale': 'en' } };
  const proof = { flowId: challengeId, factor: 'email', expiresAt: new Date(0).toISOString() };

  fixture.firstProof.start.mockResolvedValue(proof);

  await expect(fixture.dispatch('POST', `${path}/start`, {}, owner)).resolves.toMatchObject({
    status: 200,
    body: proof,
  });

  expect(fixture.firstProof.start).toHaveBeenCalledExactlyOnceWith('synthetic-session', owner.user, 'en');

  const submitted = { flowId: proof.flowId, factor: { kind: 'email', code: '123456' } };

  await expect(fixture.dispatch('POST', `${path}/registration/options`, submitted, owner)).resolves.toMatchObject({
    status: 200,
    body: { challengeId, options: { rp: { id: 'vault.example.test' } } },
  });

  expect(fixture.passkeys.registrationOptions).toHaveBeenCalledExactlyOnceWith(
    'synthetic-session',
    owner.user,
    undefined,
    'combined',
    submitted,
  );

  await expect(
    fixture.dispatch('POST', `${path}/registration/verify`, { challengeId, response: registration }, owner),
  ).resolves.toMatchObject({ status: 201, body: { access: 'full', user: { id: user.id } } });

  expect(fixture.passkeys.register).toHaveBeenCalledExactlyOnceWith(
    'synthetic-session',
    challengeId,
    registration,
    undefined,
    { user: owner.user, origin: owner.origin, purpose: 'combined', first: true },
  );
});

it.each([
  [2420, 204],
  [2421, 400],
])('applies the signature size bound to a %i-byte Vault assertion', async (size, status) => {
  const fixture = routes('on');
  const response = {
    ...assertion,
    response: { ...assertion.response, signature: Buffer.alloc(size).toString('base64url') },
  };

  await expect(
    fixture.dispatch('POST', '/vault/unlock-passkeys/authentication/verify', { challengeId, response }, vaultOwner),
  ).resolves.toMatchObject({ status });
});

it.each([
  ['/passkeys/registration/verify', accountOwner, registration, {}],
  ['/passkeys/authentication/verify', accountOwner, assertion, {}],
  ['/passkeys/combined/registration/verify', vaultOwner, registration, {}],
  ['/passkeys/combined/authentication/verify', vaultOwner, assertion, {}],
  ['/passkeys/combined/step-up/verify', vaultOwner, assertion, { intent: 'synthetic' }],
  ['/passkeys/change/registration/verify', vaultOwner, registration, {}],
  ['/vault/unlock-passkeys/authentication/verify', vaultOwner, assertion, {}],
] as const)('rejects extra fields at every level of %s', async (path, owner, key, extras) => {
  const fixture = routes('on');
  const body = { challengeId, response: key, ...extras };
  const forbidden = [
    { unknown: true },
    { clientExtensionResults: {} },
    { clientExtensionResults: { prf: { results: { first: 'synthetic' } } } },
    { extensions: {} },
  ];

  for (const fields of forbidden) {
    for (const input of [
      { ...body, ...fields },
      { ...body, response: { ...key, ...fields } },
      { ...body, response: { ...key, response: { ...key.response, ...fields } } },
    ]) {
      await expect(fixture.dispatch('POST', path, input, owner)).resolves.toMatchObject({
        status: 400,
        body: { error: 'request_invalid' },
      });
    }
  }
});

it.each([
  ['/passkeys/registration/options', accountOwner, {}],
  ['/passkeys/authentication/options', accountOwner, {}],
  ['/passkeys/combined/registration/options', vaultOwner, { email: user.email }],
  ['/passkeys/combined/authentication/options', vaultOwner, {}],
  ['/passkeys/combined/step-up/options', vaultOwner, { intent: 'synthetic' }],
  ['/passkeys/change/start', vaultOwner, {}],
  [
    '/passkeys/change/registration/options',
    vaultOwner,
    { flowId: challengeId, factor: { kind: 'email', code: '123456' } },
  ],
  ['/vault/unlock-passkeys/authentication/options', vaultOwner, {}],
] as const)('rejects extra body and query fields on %s', async (path, owner, body) => {
  const fixture = routes('on');

  await expect(fixture.dispatch('POST', path, { ...body, extensions: {} }, owner)).resolves.toMatchObject({
    status: 400,
    body: { error: 'request_invalid' },
  });

  await expect(fixture.dispatch('POST', `${path}?extra=true`, body, owner)).resolves.toMatchObject({
    status: 400,
    body: { error: 'request_invalid' },
  });
});

it('accepts the wire size of a signature from an offered authenticator algorithm', () => {
  const request = vaultPasskeyContracts.verify.request;
  const parse = (size: number) =>
    request.safeParse({
      params: {},
      query: {},
      body: {
        challengeId,
        response: {
          ...assertion,
          response: { ...assertion.response, signature: Buffer.alloc(size).toString('base64url') },
        },
      },
    });

  expect(parse(2420).success).toBe(true);
  expect(parse(4097).success).toBe(false);
});

it.each(['options', 'verify'])('has no vault-only registration %s endpoint', async (step) => {
  const fixture = routes('on');

  await expect(
    fixture.dispatch('POST', `/vault/unlock-passkeys/registration/${step}`, {}, vaultOwner),
  ).rejects.toBeUndefined();

  expect(fixture.passkeys.registrationOptions).not.toHaveBeenCalled();
  expect(fixture.passkeys.register).not.toHaveBeenCalled();
});

it('projects only known registration options and nested fields', async () => {
  const fixture = routes('on');
  const result = await fixture.dispatch('POST', '/passkeys/combined/registration/options', { email: user.email });

  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ options: { rp: { id: 'vault.example.test', name: 'Nive' } } });
  expect(JSON.stringify(result.body)).not.toMatch(/extensions|extra/);
});

it.each([
  ['GET', '/passkeys', accountOwner],
  ['GET', '/passkeys/vault-credentials', vaultOwner],
  ['PATCH', `/passkeys/${user.credentialId}`, accountOwner],
  ['DELETE', `/passkeys/${user.credentialId}`, accountOwner],
  ['GET', '/vault/unlock-passkeys', vaultOwner],
  ['PATCH', `/vault/unlock-passkeys/${user.credentialId}`, vaultOwner],
  ['DELETE', `/vault/unlock-passkeys/${user.credentialId}`, vaultOwner],
] as const)('rejects extra metadata fields on %s %s', async (method, path, owner) => {
  const fixture = routes('on');
  const body = method === 'PATCH' ? { label: 'Synthetic' } : {};

  await expect(fixture.dispatch(method, `${path}?extra=true`, body, owner)).resolves.toMatchObject({
    status: 400,
    body: { error: 'request_invalid' },
  });

  await expect(fixture.dispatch(method, path, { ...body, clientExtensionResults: {} }, owner)).resolves.toMatchObject({
    status: 400,
    body: { error: 'request_invalid' },
  });
});

it('binds replacement routes to the Vault session and sends a notice after commit', async () => {
  const fixture = routes('on');
  const path = '/passkeys/change/replace';
  const operationId = challengeId;
  const owner = { ...vaultOwner, headers: { 'x-auth-locale': 'en' } };

  for (const [step, body, status] of [
    ['start', { proof: 'passkey' }, 200],
    ['proof', { operationId, proof: { kind: 'passkey', challengeId, response: assertion } }, 200],
    ['registration/options', { operationId, pinScopes: [] }, 200],
    ['registration/verify', { operationId, challengeId, response: registration }, 200],
    ['commit', { operationId, challengeId, response: assertion }, 200],
    ['cancel', { operationId }, 204],
  ] as const) {
    await expect(fixture.dispatch('POST', `${path}/${step}`, body, accountOwner)).resolves.toMatchObject({
      status: 403,
    });

    await expect(
      fixture.dispatch('POST', `${path}/${step}`, { ...body, extensions: {} }, owner),
    ).resolves.toMatchObject({
      status: 400,
    });

    const result = await fixture.dispatch('POST', `${path}/${step}`, body, owner);

    expect(result.status).toBe(status);
    expect(JSON.stringify(result.body) ?? '').not.toContain('extensions');
  }

  expect(fixture.replacement.start).toHaveBeenCalledOnce();
  expect(fixture.replacement.commit).toHaveBeenCalledWith(
    'synthetic-session',
    user,
    operationId,
    challengeId,
    assertion,
  );
  expect(fixture.logIn).toHaveBeenCalledExactlyOnceWith(user, expect.any(Function));
  expect(fixture.notifications.notify).toHaveBeenCalledExactlyOnceWith(user.email, 'passkey_replaced', 'en');
});
