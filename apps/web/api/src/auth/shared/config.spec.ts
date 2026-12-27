import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('production authentication origins', () => {
  const split = {
    origin: 'https://vault.example.test:8443',
    authOrigin: 'https://auth.example.test:8443',
    appOrigin: 'https://app.example.test:8443',
    secret,
  };

  beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));
  afterEach(() => vi.unstubAllEnvs());

  it('derives the RP ID from a matching Vault hostname and permits local container origins', () => {
    expect(authConfig(split)).toMatchObject({
      origin: split.origin,
      vaultRpId: 'vault.example.test',
      secure: true,
    });
    expect(
      authConfig({
        origin: 'http://vault.nive.localhost:8080',
        authOrigin: 'http://auth.nive.localhost:8080',
        appOrigin: 'http://app.nive.localhost:8080',
        secret,
      }),
    ).toMatchObject({ vaultRpId: 'vault.nive.localhost', secure: false });
  });

  it.each([
    { origin: 'https://other.example.test:8443' },
    { origin: split.authOrigin, authOrigin: split.origin },
    { origin: 'https://vault.other.test:8443' },
    { origin: 'https://child.vault.example.test:8443' },
    { origin: 'https://vault.example.test:9443' },
    { origin: 'http://vault.example.test:8443' },
    { origin: undefined },
    { authOrigin: undefined },
    { appOrigin: undefined },
    { appOrigin: '' },
  ])('refuses invalid or incomplete split origins %j', (override) => {
    expect(() => authConfig({ ...split, ...override })).toThrow('auth_configuration_invalid');
  });

  it('requires a valid explicit standalone Vault origin even when AUTH_ORIGIN is configured', () => {
    vi.stubEnv('AUTH_ORIGIN', split.authOrigin);

    expect(authConfig({ origin: split.origin, secret }).vaultRpId).toBe('vault.example.test');

    for (const origin of [undefined, '', 'https://auth.example.test', 'http://127.0.0.1:8080']) {
      expect(() => authConfig({ origin, secret })).toThrow('auth_configuration_invalid');
    }
  });
});
