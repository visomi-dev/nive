import { expect, it } from 'vitest';

import { validProductionVaultOrigins } from './vault-origins';

it.each([
  [
    'https://vault.tenant.example.test:8443',
    'https://auth.tenant.example.test:8443',
    'https://app.tenant.example.test:8443',
  ],
  ['http://vault.nive.localhost:8080', 'http://auth.nive.localhost:8080', 'http://app.nive.localhost:8080'],
])('accepts the matching origins for %s', (vault, auth, app) => {
  expect(validProductionVaultOrigins(new URL(vault), new URL(auth), new URL(app))).toBe(true);
});

it.each([
  'https://other.example.test',
  'https://vault',
  'https://vault..example.test',
  'https://vault.example.test.',
  'http://vault.example.test',
  'ftp://vault.nive.localhost',
])('rejects %s as a standalone Vault origin', (origin) => {
  expect(validProductionVaultOrigins(new URL(origin))).toBe(false);
});

it('checks the standalone Vault host and verifies both siblings when supplied', () => {
  const vault = new URL('https://vault.example.test');
  const auth = new URL('https://auth.example.test');
  const app = new URL('https://app.example.test');

  expect(validProductionVaultOrigins(vault)).toBe(true);
  expect(validProductionVaultOrigins(vault, auth)).toBe(false);
  expect(validProductionVaultOrigins(vault, undefined, app)).toBe(false);
  expect(validProductionVaultOrigins(vault, app, auth)).toBe(false);
  expect(validProductionVaultOrigins(vault, auth, new URL('https://app.other.test'))).toBe(false);
  expect(validProductionVaultOrigins(vault, auth, new URL('https://app.example.test:8443'))).toBe(false);
  expect(validProductionVaultOrigins(vault, auth, new URL('http://app.example.test'))).toBe(false);
});
