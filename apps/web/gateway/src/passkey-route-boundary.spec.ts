import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { RequestHandler } from 'express';
import { expect, it, vi } from 'vitest';

import { createGatewayApp } from './app';
import { webOrigins } from './web-origins';

const production = {
  NODE_ENV: 'production',
  SITE_ORIGIN: 'https://www.example.test:8443',
  AUTH_ORIGIN: 'https://auth.example.test:8443',
  APP_ORIGIN: 'https://app.example.test:8443',
  VAULT_ORIGIN: 'https://vault.example.test:8443',
};

it('accepts explicitly configured sibling production origins and the loopback container origins', () => {
  expect(webOrigins(production, 8080).vault).toBe(production.VAULT_ORIGIN);
  expect(
    webOrigins(
      {
        NODE_ENV: 'production',
        SITE_ORIGIN: 'http://www.nive.localhost:8080',
        AUTH_ORIGIN: 'http://auth.nive.localhost:8080',
        APP_ORIGIN: 'http://app.nive.localhost:8080',
        VAULT_ORIGIN: 'http://vault.nive.localhost:8080',
        APEX_ORIGIN: 'http://nive.localhost:8080',
      },
      8080,
    ).vault,
  ).toBe('http://vault.nive.localhost:8080');
});

it.each([
  { VAULT_ORIGIN: production.SITE_ORIGIN },
  { APP_ORIGIN: production.AUTH_ORIGIN },
  { SITE_ORIGIN: 'https://www.example.test:8443/path' },
  { VAULT_ORIGIN: 'http://vault.example.test:8443' },
  { VAULT_ORIGIN: undefined },
  { AUTH_ORIGIN: undefined },
  { APP_ORIGIN: undefined },
  { SITE_ORIGIN: undefined },
])('rejects an invalid or missing production origin %j', (override) => {
  expect(() => webOrigins({ ...production, ...override }, 8080)).toThrow('gateway_configuration_invalid');
});

const apiResponse: RequestHandler = (_request, response) => {
  response.sendStatus(204);
};

const api = {
  createApp: () => apiResponse,
  authConfig: vi.fn(),
  createAuthentication: vi.fn(),
};

it('keeps browser authentication on the app origin and reserves the published client routes on the former Vault', async () => {
  const origins = webOrigins({}, 3000);
  const server = createGatewayApp({ api, origins }).listen(0, '127.0.0.1');

  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;
  const status = (origin: string, path: string, method: string) =>
    new Promise<number>((resolve, reject) => {
      const host = new URL(origin).host;

      request({ hostname: '127.0.0.1', port, path, method, headers: { host, origin } }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      })
        .on('error', reject)
        .end();
    });

  try {
    for (const path of [
      '/api/auth/google/account/passkey/complete',
      '/api/auth/google/account/vault/options',
      '/api/vault/unlock-passkeys/authentication/options',
    ]) {
      await expect(status(origins.site, path, 'POST')).resolves.toBe(204);

      for (const former of [origins.auth, origins.app, origins.vault]) {
        await expect(status(former, path, 'POST')).resolves.toBe(404);
      }
    }

    await expect(status(origins.vault, '/api/vault/workspaces', 'GET')).resolves.toBe(204);

    await expect(status(origins.vault, '/api/vault/unlock-passkeys', 'GET')).resolves.toBe(404);

    await expect(status(origins.vault, '/api/vault/workspaces', 'DELETE')).resolves.toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
