import { describe, expect, it } from 'vitest';

import { credentialWriteFailed, requireTopLevel } from './combined-ceremony';
import { authenticationResponseSchema } from './contract';

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

describe('top-level combined passkey requirements', () => {
  it('accepts a top-level document and rejects cross-origin frames or malformed data', () => {
    expect(() => requireTopLevel(encode({ crossOrigin: false }))).not.toThrow();
    expect(() => requireTopLevel(encode({ crossOrigin: true }))).toThrow('passkey_invalid');
    expect(() => requireTopLevel(encode({ topOrigin: 'https://foreign.example.test' }))).toThrow('passkey_invalid');
    expect(() => requireTopLevel('invalid')).toThrow('passkey_invalid');
  });

  it('rejects noncanonical encodings, mismatched IDs and extension objects', () => {
    const response = {
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key' as const,
      response: { clientDataJSON: encode({}), authenticatorData: 'Ag', signature: 'Aw' },
    };

    expect(authenticationResponseSchema.safeParse(response).success).toBe(true);

    for (const fields of [{ rawId: 'Aw' }, { rawId: 'AR' }, { rawId: 'AQ=' }, { clientExtensionResults: {} }]) {
      expect(authenticationResponseSchema.safeParse({ ...response, ...fields }).success).toBe(false);
    }
  });
});

it('preserves write failures unrelated to the active passkey index', () => {
  const error = new Error('synthetic query failure', {
    cause: { code: '23505', constraint: 'auth_credentials_credential_id_key' },
  });

  expect(() => credentialWriteFailed(error)).toThrow(error);
  expect(() => credentialWriteFailed('synthetic failure')).toThrow('synthetic failure');
});
