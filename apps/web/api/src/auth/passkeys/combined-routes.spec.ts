import { HttpError } from '@visomi-stack/web-backend-shared';
import { describe, expect, it } from 'vitest';

import { challengeId, routerFixture, user } from '../../../tests/support/auth-router';
import { authConfig } from '../shared/config';

import { vaultPasskeyContracts } from './contract';

const routes = () =>
  routerFixture(
    authConfig({
      origin: 'https://vault.example.test',
      secret: 'synthetic-session-secret-with-32-bytes',
    }),
  );

describe('combined registration resumption and step-up routes', () => {
  const path = '/passkeys/combined';

  it('reports stale challenges consistently during resume', async () => {
    const fixture = routes();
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
    const fixture = routes();
    const start = await fixture.dispatch('POST', `${path}/step-up/start`, {}, { user });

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

    expect(fixture.passkeys.authenticationOptions).toHaveBeenLastCalledWith('synthetic-session', {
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

    expect(fixture.stepUp.require).toHaveBeenCalledWith('synthetic-session', intent, user);
  });
});

const vaultOwner = { user, origin: 'https://vault.example.test' };
const accountOwner = { user, origin: 'https://auth.example.test' };
const credential = { id: 'AQ', rawId: 'AQ', type: 'public-key' };
const registration = { ...credential, response: { clientDataJSON: 'Ag', attestationObject: 'Aw' } };
const assertion = { ...credential, response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA' } };

function expectSessionRotation(fixture: ReturnType<typeof routes>) {
  expect(fixture.logIn).not.toHaveBeenCalled();
  expect(fixture.save).not.toHaveBeenCalled();
  expect(fixture.rotation.transaction).toHaveBeenCalledOnce();
  expect(fixture.rotation.lock).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'update');
  expect(fixture.createSession).toHaveBeenCalledOnce();
  const [request, data] = fixture.createSession.mock.calls[0];
  const sid = request.sessionID;

  expect(sid).toMatch(/^[A-Za-z0-9_-]{32}$/);
  expect(sid).not.toBe('synthetic-session');
  expect(data).toMatchObject({ passport: { user: { id: user.id } }, csrf: expect.any(String) });
  expect(data.csrf).not.toBe('synthetic_csrf');
  expect(fixture.rotation.rows.get(sid)).toMatchObject({ sid, sess: data, revokedAt: null });
  expect(fixture.rotation.rows.get('synthetic-session')).toMatchObject({
    revokedAt: expect.any(Date),
    expire: new Date(0),
    sess: {},
  });
  expect(fixture.rotation.moveSubscription).toHaveBeenCalledExactlyOnceWith('synthetic-session', user.id, sid);

  return data;
}

it('starts independent proof and registers the first passkey for the Vault session', async () => {
  const fixture = routes();
  const path = '/passkeys/change';
  const owner = {
    ...vaultOwner,
    user: { ...user, method: 'password' as const },
    headers: { 'x-auth-locale': 'en' },
    totpEnrolled: 'synthetic-enrollment',
  };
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
    submitted,
  );

  await expect(
    fixture.dispatch('POST', `${path}/registration/verify`, { challengeId, response: registration }, owner),
  ).resolves.toMatchObject({ status: 201, body: { access: 'full', user: { id: user.id } } });

  expect(fixture.passkeys.register).toHaveBeenCalledExactlyOnceWith('synthetic-session', challengeId, registration, {
    user: owner.user,
    first: true,
  });
  expect(expectSessionRotation(fixture).totpEnrolled).toBe(owner.totpEnrolled);
});

it.each([
  [2420, 204],
  [2421, 400],
])('applies the signature size bound to a %i-byte Vault assertion', async (size, status) => {
  const fixture = routes();
  const response = {
    ...assertion,
    response: { ...assertion.response, signature: Buffer.alloc(size).toString('base64url') },
  };

  await expect(
    fixture.dispatch('POST', '/vault/unlock-passkeys/authentication/verify', { challengeId, response }, vaultOwner),
  ).resolves.toMatchObject({ status });
});

it.each([
  ['/passkeys/combined/registration/verify', vaultOwner, registration, {}],
  ['/passkeys/combined/authentication/verify', vaultOwner, assertion, {}],
  ['/passkeys/combined/step-up/verify', vaultOwner, assertion, { intent: 'synthetic' }],
  ['/passkeys/change/registration/verify', vaultOwner, registration, {}],
  ['/vault/unlock-passkeys/authentication/verify', vaultOwner, assertion, {}],
] as const)('rejects extra fields at every level of %s', async (path, owner, key, extras) => {
  const fixture = routes();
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
  const fixture = routes();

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
  const fixture = routes();

  await expect(
    fixture.dispatch('POST', `/vault/unlock-passkeys/registration/${step}`, {}, vaultOwner),
  ).rejects.toBeUndefined();

  expect(fixture.passkeys.registrationOptions).not.toHaveBeenCalled();
  expect(fixture.passkeys.register).not.toHaveBeenCalled();
});

it('projects only known registration options and nested fields', async () => {
  const fixture = routes();
  const result = await fixture.dispatch('POST', '/passkeys/combined/registration/options', { email: user.email });

  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ options: { rp: { id: 'vault.example.test', name: 'Nive' } } });
  expect(JSON.stringify(result.body)).not.toMatch(/extensions|extra/);
});

it.each([
  ['GET', '/passkeys/vault-credentials', vaultOwner],
  ['GET', '/vault/unlock-passkeys', vaultOwner],
  ['PATCH', `/vault/unlock-passkeys/${user.credentialId}`, vaultOwner],
  ['DELETE', `/vault/unlock-passkeys/${user.credentialId}`, vaultOwner],
] as const)('rejects extra metadata fields on %s %s', async (method, path, owner) => {
  const fixture = routes();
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
  const fixture = routes();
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
    { challengeId, response: assertion },
    false,
  );
  expect(expectSessionRotation(fixture).totpEnrolled).toBeUndefined();
  expect(fixture.notifications.notify).toHaveBeenCalledExactlyOnceWith(user.email, 'passkey_replaced', 'en');
});
