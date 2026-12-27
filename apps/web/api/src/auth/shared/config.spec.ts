import { describe, expect, it, vi } from 'vitest';

import { authConfig } from './config';

const secret = 'synthetic-session-key-32-bytes-minimum';

describe('trusted authentication configuration', () => {
  it('permits insecure cookies only on explicit loopback development origins', () => {
    expect(authConfig({ origin: 'http://localhost:3307', secret })).toMatchObject({
      secure: false,
      cookieName: 'visomi.sid',
    });
    expect(authConfig({ origin: 'https://app.example.test', secret })).toMatchObject({
      secure: true,
      cookieName: '__Host-visomi.sid',
    });
  });

  it.each([
    { origin: 'http://example.test' },
    { origin: 'https://app.example.test/path' },
    { origin: 'https://test' },
    { origin: 'https://app.example.test?query=x' },
    { origin: 'invalid' },
  ])('rejects an unsafe origin %j', (input) => {
    expect(() => authConfig({ ...input, secret })).toThrow('auth_configuration_invalid');
  });

  it('rejects missing and weak session secrets without including the secret in errors', () => {
    expect(() => authConfig({ origin: 'http://localhost', secret: 'short' })).toThrow('auth_configuration_invalid');
  });
});

it('requires the exact production Vault origin and derives its relying party', () => {
  vi.stubEnv('NODE_ENV', 'production');

  try {
    expect(authConfig({ origin: 'https://vault.gonive.com', secret }).vaultRpId).toBe('vault.gonive.com');

    for (const origin of [
      'https://auth.gonive.com',
      'https://child.vault.gonive.com',
      'https://vault.gonive.com:8443',
    ]) {
      expect(() => authConfig({ origin, secret })).toThrow('auth_configuration_invalid');
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
