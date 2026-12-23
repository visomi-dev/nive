import { describe, expect, it, vi } from 'vitest';

import { assertionFields, createCombinedCredential, takePrfResult } from './combined-webauthn';

describe('combined credential PRF', () => {
  it('accepts the result returned during create and sends only attestation fields', async () => {
    const first = new Uint8Array(32).fill(7);
    const salt = new Uint8Array(32).fill(9);
    const create = vi.fn().mockResolvedValue({
      id: 'AQ',
      rawId: new Uint8Array([1]).buffer,
      type: 'public-key',
      getClientExtensionResults: () => ({ prf: { results: { first } } }),
      toJSON: vi.fn(() => {
        throw new Error('Extensions must not be serialized');
      }),
      response: { clientDataJSON: new Uint8Array([2]).buffer, attestationObject: new Uint8Array([3]).buffer },
    });
    const view = {
      isSecureContext: true,
      location: { hostname: 'vault.example.test' },
      navigator: { credentials: { create } },
    } as unknown as Window;

    Object.defineProperty(view, 'top', { value: view });

    const result = await createCombinedCredential(
      view,
      {
        rp: { name: 'Example', id: 'vault.example.test' },
        user: { name: 'synthetic@example.test', id: 'AQ', displayName: 'Synthetic' },
        challenge: 'BA',
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      },
      salt,
      new AbortController().signal,
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].publicKey.extensions.prf.eval.first).toBe(salt);
    expect(result.response).toEqual({
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'Ag', attestationObject: 'Aw', transports: undefined },
    });

    expect(result.secret).toEqual(new Uint8Array(32).fill(7));
    expect(first).toEqual(new Uint8Array(32));

    result.secret?.fill(0);
  });

  it('requires usable bytes, clears malformed output and excludes client extensions from assertions', () => {
    const bad = new Uint8Array(31).fill(6);
    const rawId = new Uint8Array([1]).buffer;
    const key = {
      id: 'AQ',
      rawId,
      response: { clientDataJSON: rawId, authenticatorData: rawId, signature: rawId, userHandle: null },
      getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: bad } } }),
    } as unknown as PublicKeyCredential;

    expect(takePrfResult(key)).toBeUndefined();
    expect(bad).toEqual(new Uint8Array(31));
    expect(assertionFields(key)).toEqual({
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key',
      response: { clientDataJSON: 'AQ', authenticatorData: 'AQ', signature: 'AQ' },
    });
  });
});
