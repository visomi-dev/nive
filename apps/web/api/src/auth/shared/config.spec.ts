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
  const shared = {
    origin: 'https://www.example.test:8443',
    runtimeOrigin: 'https://vault.example.test:8443',
    secret,
  };

  beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));
  afterEach(() => vi.unstubAllEnvs());

  it('uses the exact site hostname as the RP ID and permits local container origins', () => {
    expect(authConfig(shared)).toMatchObject({
      origin: shared.origin,
      vaultRpId: 'www.example.test',
      secure: true,
    });
    expect(
      authConfig({
        origin: 'http://www.nive.localhost:8080',
        runtimeOrigin: 'http://vault.nive.localhost:8080',
        secret,
      }),
    ).toMatchObject({ vaultRpId: 'www.nive.localhost', secure: false });
  });

  it.each([
    { origin: undefined },
    { origin: 'http://127.0.0.1:8080' },
    { runtimeOrigin: shared.origin },
    { runtimeOrigin: 'https://app.example.test' },
    { runtimeOrigin: 'http://vault.nive.localhost' },
  ])('refuses invalid configuration %j', (override) => {
    expect(() => authConfig({ ...shared, ...override })).toThrow('auth_configuration_invalid');
  });
});
