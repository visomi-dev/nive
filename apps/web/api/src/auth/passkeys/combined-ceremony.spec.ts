import { describe, expect, it } from 'vitest';

import { requireCombinedVaultAssertion, requireTopLevel } from './combined-ceremony';

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

describe('top-level combined passkey requirements', () => {
  it('accepts a top-level document and rejects cross-origin frames or malformed data', () => {
    expect(() => requireTopLevel(encode({ crossOrigin: false }))).not.toThrow();
    expect(() => requireTopLevel(encode({ crossOrigin: true }))).toThrow('passkey_invalid');
    expect(() => requireTopLevel(encode({ topOrigin: 'https://foreign.example.test' }))).toThrow('passkey_invalid');
    expect(() => requireTopLevel('invalid')).toThrow('passkey_invalid');
  });

  it('requires an empty extension object on the existing vault verification route for a combined credential', () => {
    const response = {
      id: 'AQ',
      rawId: 'AQ',
      type: 'public-key' as const,
      response: { clientDataJSON: encode({}), authenticatorData: 'Ag', signature: 'Aw' },
    };

    expect(() => requireCombinedVaultAssertion({ ...response, clientExtensionResults: {} })).not.toThrow();
    const extra = { prf: { results: { first: 'synthetic' } } };

    expect(() => requireCombinedVaultAssertion({ ...response, clientExtensionResults: extra })).toThrow(
      'passkey_invalid',
    );
  });
});
