import { enrollVaultPasskey } from './unlock-passkeys';

it.each([
  { kind: 'combined', credential: { credentialId: 'AQ', combined: true } },
  { kind: 'vault-only', credential: { credentialId: 'AQ' } },
])('does not start creation when a $kind credential is already registered', async ({ credential }) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ credentials: [credential] }));
  const create = vi.fn();
  const view = { fetch, navigator: { credentials: { create } } } as unknown as Window;

  await expect(enrollVaultPasskey(view, new AbortController().signal)).rejects.toMatchObject({
    code: 'passkey-not-registered',
  });

  expect(fetch).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});

it('requests PRF locally when legacy Vault registration options have no extensions', async () => {
  const hostname = 'vault.example.test';
  const signal = new AbortController().signal;
  const bytes = Uint8Array.of(1).buffer;
  const key = {
    id: 'AQ',
    rawId: bytes,
    type: 'public-key',
    response: { clientDataJSON: bytes, attestationObject: bytes },
    getClientExtensionResults: () => ({ prf: { enabled: true } }),
  };
  const create = vi.fn<CredentialsContainer['create']>().mockResolvedValue(key);
  const session = { csrfToken: 'synthetic-csrf' };
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ credentials: [] }))
    .mockResolvedValueOnce(Response.json(session))
    .mockResolvedValueOnce(
      Response.json({
        challengeId: 'synthetic-challenge',
        options: {
          challenge: 'AQ',
          rp: { name: 'Vault', id: hostname },
          user: { id: 'AQ', name: 'Synthetic', displayName: 'Synthetic' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        },
      }),
    )
    .mockResolvedValueOnce(Response.json(session))
    .mockResolvedValueOnce(new Response(null, { status: 201 }));
  const view = {
    isSecureContext: true,
    location: { hostname },
    navigator: { credentials: { create } },
    fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  } as unknown as Window;

  Object.defineProperty(view, 'top', { value: view });

  await expect(enrollVaultPasskey(view, signal)).resolves.toBe('AQ');

  expect(create).toHaveBeenCalledExactlyOnceWith({
    signal,
    publicKey: expect.objectContaining({ extensions: { prf: {} } }),
  });

  expect(fetch.mock.calls[4][0]).toBe('/api/vault/unlock-passkeys/registration/verify');

  expect(JSON.parse(String(fetch.mock.calls[4][1]?.body))).toStrictEqual({
    challengeId: 'synthetic-challenge',
    response: {
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'AQ', attestationObject: 'AQ' },
    },
  });
});
